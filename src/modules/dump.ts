/**
 * Copyright (c) 2026 Deltax App
 * Licensed under the MIT License.
 * See LICENSE in the project root for license information.
 */

import { InlineKeyboard, InputFile } from 'grammy';
import { BaseModule, type CommandContext } from '../core';
import { escapeHtml } from '../html';
import type { BotContext } from '../types';
import {
  extractPartitionBytes,
  getChatId,
  isGuestMode,
  logger,
  MAX_PARTITION_RAW_BYTES,
  parsePayloadManifest,
  TELEGRAM_RAW_LIMIT_BYTES,
  type PayloadManifest,
  type PayloadPartition,
} from '../utils';

export const DUMP_GRID_COLS = 2;
export const DUMP_GRID_ROWS = 4;
export const DUMP_PAGE_SIZE = DUMP_GRID_COLS * DUMP_GRID_ROWS; // 8 items per page
const SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes

export interface DumpSession {
  id: string;
  manifest: PayloadManifest;
  createdAt: number;
}

export interface ParsedDumpArgs {
  url: string | null;
  partitions: string[];
  listOnly: boolean;
}

export function formatBytesMb(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return mb >= 10 ? `${mb.toFixed(0)}M` : `${mb.toFixed(1)}M`;
}

/**
 * Parses `/dump` arguments flexibly: URL can appear anywhere in input or in replied text.
 */
export function parseDumpArgs(input: string, replyText?: string): ParsedDumpArgs {
  const tokens = input.trim().split(/\s+/).filter(Boolean);

  let url: string | null = null;
  let listOnly = false;
  const partitions: string[] = [];

  for (const tok of tokens) {
    if (!url && /^https?:\/\/\S+$/i.test(tok)) {
      url = tok;
      continue;
    }
    const clean = tok.toLowerCase().replace(/\.img$/i, '');
    if (clean === 'list' || clean === '--list' || clean === '-l') {
      listOnly = true;
      continue;
    }
    if (/^[a-z0-9_]+$/.test(clean) && !partitions.includes(clean)) {
      partitions.push(clean);
    }
  }

  if (!url && replyText) {
    const match = replyText.match(/https?:\/\/\S+/i);
    if (match) {
      url = match[0];
    }
  }

  return {
    url,
    partitions,
    listOnly: listOnly || partitions.length === 0,
  };
}

/**
 * Builds a 2-column paginated InlineKeyboard of downloadable partitions + quick presets.
 */
export function buildDumpKeyboard(
  sid: string,
  partitions: PayloadPartition[],
  page = 1,
  isGuest = false
): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  const safeParts = partitions.filter((p) => p.size <= MAX_PARTITION_RAW_BYTES);
  const safeNames = new Set(safeParts.map((p) => p.name));

  // Quick preset row when common partitions are present
  const hasLk = safeNames.has('lk');
  const hasBoot = safeNames.has('boot');
  const hasVendorBoot = safeNames.has('vendor_boot');
  if (hasLk && hasBoot) {
    keyboard.text('📦 lk + boot', `dump:preset:${sid}:lb`);
    if (hasVendorBoot) {
      keyboard.text('📦 lk + boot + vendor_boot', `dump:preset:${sid}:lbv`);
    }
    keyboard.row();
  }

  const totalItems = safeParts.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / DUMP_PAGE_SIZE));
  const currentPage = Math.max(1, Math.min(page, totalPages));
  const startIdx = (currentPage - 1) * DUMP_PAGE_SIZE;
  const pageItems = safeParts.slice(startIdx, startIdx + DUMP_PAGE_SIZE);

  let col = 0;
  for (const part of pageItems) {
    const suffix = part.size > TELEGRAM_RAW_LIMIT_BYTES ? '.gz' : '';
    const label = `${part.name} (${formatBytesMb(part.size)}${suffix})`;
    keyboard.text(label, `dump:get:${sid}:${part.name}`);
    col++;
    if (col === DUMP_GRID_COLS) {
      keyboard.row();
      col = 0;
    }
  }
  if (col > 0) {
    keyboard.row();
  }

  if (totalPages > 1) {
    const prevPage = currentPage > 1 ? currentPage - 1 : totalPages;
    const nextPage = currentPage < totalPages ? currentPage + 1 : 1;
    keyboard
      .text('‹ Prev', `dump:page:${sid}:${prevPage}`)
      .text(`${currentPage}/${totalPages}`, `dump:noop:${currentPage}:${totalPages}`)
      .text('Next ›', `dump:page:${sid}:${nextPage}`)
      .row();
  }

  if (!isGuest) {
    keyboard.text('Close', 'dump:close');
  }

  return keyboard;
}

/**
 * Renders the interactive OTA partition menu message and keyboard.
 */
export function renderDumpMenu(
  sid: string,
  manifest: PayloadManifest,
  page = 1,
  prefix = '/',
  isGuest = false
): { text: string; keyboard: InlineKeyboard } {
  const safeParts = manifest.partitions.filter((p) => p.size <= MAX_PARTITION_RAW_BYTES);
  const blockedParts = manifest.partitions.filter((p) => p.size > MAX_PARTITION_RAW_BYTES);
  const fileName = manifest.url.split('/').pop()?.split('?')[0] || 'ota.zip';

  let text =
    `<b>OTA Payload Dumper</b>\n` +
    `<b>File:</b> <code>${escapeHtml(fileName)}</code>\n` +
    `<b>Downloadable:</b> ${safeParts.length} partition(s)\n`;

  if (blockedParts.length > 0) {
    const blockedNames = blockedParts
      .map((p) => `${escapeHtml(p.name)} (${formatBytesMb(p.size)})`)
      .join(', ');
    text += `\n<blockquote expandable><b>Skipped (&gt;128 MB Worker limit):</b>\n${blockedNames}</blockquote>\n`;
  }

  text +=
    `\nTap a partition button below to extract &amp; download, or run:\n` +
    `<code>${escapeHtml(prefix)}dump lk boot vendor_boot &lt;url&gt;</code>`;

  const keyboard = buildDumpKeyboard(sid, manifest.partitions, page, isGuest);
  return { text, keyboard };
}

function generateSessionId(): string {
  return Math.random().toString(36).slice(2, 10);
}

/**
 * DumpModule extracts partition images (lk, boot, vendor_boot, dtbo, etc.)
 * from remote OTA payload.bin ZIP archives using HTTP Range requests.
 */
export class DumpModule extends BaseModule {
  readonly id = 'dump';
  readonly name = 'OTA Dump';
  readonly description = 'Extract lk, boot, vendor_boot & firmware images from OTA zip URLs';
  readonly version = '1.0.0';

  private readonly memorySessions = new Map<string, DumpSession>();

  private async saveSession(ctx: BotContext, session: DumpSession): Promise<void> {
    this.memorySessions.set(session.id, session);
    if (ctx.db) {
      await ctx.db
        .collection<DumpSession>('dump_sessions')
        .set(session.id, session)
        .catch((err) => logger.warn({ err }, 'failed to persist dump session'));
    }
  }

  private async getSession(ctx: BotContext, sid: string): Promise<DumpSession | null> {
    const mem = this.memorySessions.get(sid);
    if (mem && Date.now() - mem.createdAt < SESSION_TTL_MS) {
      return mem;
    }
    if (ctx.db) {
      const doc = await ctx.db
        .collection<DumpSession>('dump_sessions')
        .get(sid)
        .catch(() => null);
      if (doc && Date.now() - doc.createdAt < SESSION_TTL_MS) {
        this.memorySessions.set(sid, doc);
        return doc;
      }
    }
    return null;
  }

  private async sendExtractedPartition(
    ctx: BotContext,
    manifest: PayloadManifest,
    partition: PayloadPartition,
    chatId: number | string,
    replyToMessageId?: number
  ): Promise<void> {
    if (partition.size > MAX_PARTITION_RAW_BYTES) {
      await ctx.api.sendMessage(
        chatId,
        `❌ <b>${escapeHtml(partition.name)}</b> is <code>${formatBytesMb(partition.size)}</code>, exceeding the 128 MB Worker limit.`,
        {
          parse_mode: 'HTML',
          reply_parameters: replyToMessageId ? { message_id: replyToMessageId } : undefined,
        }
      );
      return;
    }

    const useGzip = partition.size > TELEGRAM_RAW_LIMIT_BYTES;
    const fileName = useGzip ? `${partition.name}.img.gz` : `${partition.name}.img`;

    await ctx.api.sendChatAction(chatId, 'upload_document').catch(() => {});
    const bytes = await extractPartitionBytes(manifest, partition, useGzip);

    const caption =
      `<b>${escapeHtml(fileName)}</b>\n` +
      `Raw: <code>${(partition.size / (1024 * 1024)).toFixed(2)} MB</code>` +
      (useGzip ? ` | Gzipped: <code>${(bytes.length / (1024 * 1024)).toFixed(2)} MB</code>` : '');

    await ctx.api.sendDocument(chatId, new InputFile(bytes, fileName), {
      caption,
      parse_mode: 'HTML',
      reply_parameters: replyToMessageId ? { message_id: replyToMessageId } : undefined,
    });
  }

  public setup(): void {
    this.command(
      ['dump'],
      async (ctx: CommandContext) => {
        const replyText =
          (ctx.replyMsg as { text?: string; caption?: string } | undefined)?.text ||
          (ctx.replyMsg as { text?: string; caption?: string } | undefined)?.caption;

        const parsed = parseDumpArgs(ctx.input, replyText);
        if (!parsed.url) {
          await ctx.respond(
            `<b>OTA Payload Dumper</b>\n\n` +
              `<b>Usage:</b>\n` +
              `• <code>${escapeHtml(ctx.prefix)}dump &lt;ota_zip_url&gt;</code> — Interactive partition buttons\n` +
              `• <code>${escapeHtml(ctx.prefix)}dump lk boot vendor_boot &lt;ota_zip_url&gt;</code> — Direct download`
          );
          return;
        }

        const chatId = getChatId(ctx);
        const isGuest = isGuestMode(ctx);
        const statusMsg = await ctx.respond(
          '🔍 <i>Inspecting OTA ZIP &amp; payload.bin manifest...</i>'
        );

        let manifest: PayloadManifest;
        try {
          manifest = await parsePayloadManifest(parsed.url);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await ctx.respond(
            `❌ <b>Failed to read OTA payload:</b> <code>${escapeHtml(msg)}</code>`
          );
          return;
        }

        const sid = generateSessionId();
        await this.saveSession(ctx, { id: sid, manifest, createdAt: Date.now() });

        if (parsed.listOnly) {
          const { text, keyboard } = renderDumpMenu(sid, manifest, 1, ctx.prefix, isGuest);
          const statusId = (statusMsg as { message_id?: number } | undefined)?.message_id;
          if (chatId && statusId && !isGuest) {
            await ctx.api
              .editMessageText(chatId, statusId, text, {
                parse_mode: 'HTML',
                reply_markup: keyboard,
              })
              .catch(async () => {
                await ctx.respond(text, { reply_markup: keyboard });
              });
          } else {
            await ctx.respond(text, { reply_markup: keyboard });
          }
          return;
        }

        if (!chatId) {
          await ctx.respond('❌ Cannot send documents without an active chat.');
          return;
        }

        const replyId = ctx.msg?.message_id;
        for (const reqName of parsed.partitions) {
          const part = manifest.partitions.find((p) => p.name.toLowerCase() === reqName);
          if (!part) {
            await ctx.api.sendMessage(
              chatId,
              `⚠️ Partition <code>${escapeHtml(reqName)}</code> not found in payload.bin.`,
              { parse_mode: 'HTML' }
            );
            continue;
          }
          try {
            await this.sendExtractedPartition(ctx, manifest, part, chatId, replyId);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            logger.error({ err, partition: part.name }, 'failed to extract partition');
            await ctx.api.sendMessage(
              chatId,
              `❌ Failed extracting <code>${escapeHtml(part.name)}</code>: <code>${escapeHtml(msg)}</code>`,
              { parse_mode: 'HTML' }
            );
          }
        }
      },
      {
        description: 'Extract lk, boot, vendor_boot & firmware images from OTA zip URLs',
        usage: '[partitions...] <ota_zip_url>',
        aliases: ['ota', 'payload'],
      }
    );

    // Answer callback queries concurrently
    this.callbackQuery(/^dump:(?!noop)/).fork(async (ctx: BotContext) => {
      await ctx.answerCallbackQuery().catch(() => {});
    });

    this.callbackQuery(/^dump:noop:(\d+):(\d+)$/).fork(async (ctx: BotContext) => {
      const match = ctx.callbackQuery?.data?.match(/^dump:noop:(\d+):(\d+)$/);
      const text = match ? `Page ${match[1]} of ${match[2]}` : 'Current Page';
      await ctx.answerCallbackQuery({ text }).catch(() => {});
    });

    this.callbackQuery(/^dump:page:([^:]+):(\d+)$/, async (ctx: BotContext) => {
      const match = ctx.callbackQuery?.data?.match(/^dump:page:([^:]+):(\d+)$/);
      if (!match) return;
      const [, sid, pageStr] = match;
      const session = await this.getSession(ctx, sid);
      if (!session) {
        await ctx
          .answerCallbackQuery({ text: 'Session expired. Run /dump again.', show_alert: true })
          .catch(() => {});
        return;
      }

      const isGuest = Boolean(ctx.callbackQuery?.inline_message_id || isGuestMode(ctx));
      const { text, keyboard } = renderDumpMenu(
        sid,
        session.manifest,
        parseInt(pageStr, 10) || 1,
        '/',
        isGuest
      );

      await ctx
        .editMessageText(text, {
          parse_mode: 'HTML',
          reply_markup: keyboard,
        })
        .catch(() => {});
    });

    this.callbackQuery(/^dump:get:([^:]+):([a-z0-9_]+)$/i, async (ctx: BotContext) => {
      const match = ctx.callbackQuery?.data?.match(/^dump:get:([^:]+):([a-z0-9_]+)$/i);
      if (!match) return;
      const [, sid, partName] = match;
      const session = await this.getSession(ctx, sid);
      const chatId = getChatId(ctx);
      if (!session || !chatId) {
        await ctx
          .answerCallbackQuery({ text: 'Session expired. Run /dump again.', show_alert: true })
          .catch(() => {});
        return;
      }

      const part = session.manifest.partitions.find((p) => p.name === partName);
      if (!part) return;

      const replyId = ctx.callbackQuery?.message?.message_id;
      try {
        await this.sendExtractedPartition(ctx, session.manifest, part, chatId, replyId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error({ err, partition: partName }, 'callback partition extract failed');
        await ctx.api.sendMessage(
          chatId,
          `❌ Failed extracting <code>${escapeHtml(partName)}</code>: <code>${escapeHtml(msg)}</code>`,
          { parse_mode: 'HTML' }
        );
      }
    });

    this.callbackQuery(/^dump:preset:([^:]+):(lb|lbv)$/, async (ctx: BotContext) => {
      const match = ctx.callbackQuery?.data?.match(/^dump:preset:([^:]+):(lb|lbv)$/);
      if (!match) return;
      const [, sid, mode] = match;
      const session = await this.getSession(ctx, sid);
      const chatId = getChatId(ctx);
      if (!session || !chatId) {
        await ctx
          .answerCallbackQuery({ text: 'Session expired. Run /dump again.', show_alert: true })
          .catch(() => {});
        return;
      }

      const targets = mode === 'lbv' ? ['lk', 'boot', 'vendor_boot'] : ['lk', 'boot'];
      const replyId = ctx.callbackQuery?.message?.message_id;
      for (const name of targets) {
        const part = session.manifest.partitions.find((p) => p.name === name);
        if (!part) continue;
        try {
          await this.sendExtractedPartition(ctx, session.manifest, part, chatId, replyId);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await ctx.api.sendMessage(
            chatId,
            `❌ Failed extracting <code>${escapeHtml(name)}</code>: <code>${escapeHtml(msg)}</code>`,
            { parse_mode: 'HTML' }
          );
        }
      }
    });

    this.callbackQuery('dump:close', async (ctx: BotContext) => {
      await ctx.deleteMessage().catch(() => {});
    });
  }
}
