/**
 * Copyright (c) 2026 Deltax App
 * Licensed under the MIT License.
 * See LICENSE in the project root for license information.
 */

import { InlineKeyboard, InputFile } from 'grammy';
import { BaseModule, PrefixService, type CommandContext } from '../core';
import { escapeHtml } from '../html';
import type { BotContext } from '../types';
import {
  extractPartitionBytes,
  getChatId,
  isGuestMode,
  logger,
  MAX_PARTITION_RAW_BYTES,
  parsePayloadManifest,
  statusLine,
  TELEGRAM_RAW_LIMIT_BYTES,
  type PayloadManifest,
  type PayloadPartition,
} from '../utils';
import { formatPartitionSize, renderDumpCaption } from '../utils/dump_caption';

export const DUMP_GRID_COLS = 2;
export const DUMP_GRID_ROWS = 4;
export const DUMP_PAGE_SIZE = DUMP_GRID_COLS * DUMP_GRID_ROWS; // 8 items per page
const SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes
const SESSION_EXPIRED = 'This menu expired. Run the dump command again';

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

function partitionCount(count: number): string {
  return `${count} ${count === 1 ? 'partition' : 'partitions'}`;
}

function renderDumpFailure(message: string, detail: string): string {
  return `${statusLine('fail', message)}\n<code>${escapeHtml(detail)}</code>`;
}

function renderDumpDelivery(count: number, botUsername: string): string {
  if (!count) return statusLine('fail', 'No partitions were sent');
  return (
    statusLine('ok', `Sent ${partitionCount(count)} to`) +
    ` <a href="https://t.me/${escapeHtml(botUsername)}">your chat with Delta</a>`
  );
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

  const totalItems = safeParts.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / DUMP_PAGE_SIZE));
  const currentPage = Math.max(1, Math.min(page, totalPages));
  const startIdx = (currentPage - 1) * DUMP_PAGE_SIZE;
  const pageItems = safeParts.slice(startIdx, startIdx + DUMP_PAGE_SIZE);

  let col = 0;
  for (const part of pageItems) {
    const suffix = part.size > TELEGRAM_RAW_LIMIT_BYTES ? ' · gzip' : '';
    const label = `${part.name} (${formatPartitionSize(part.size)}${suffix})`;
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
  const archiveName = manifest.url.split('/').pop()?.split('?')[0] || 'ota.zip';

  let text =
    `<b>OTA payload</b>\n` +
    `Archive: <code>${escapeHtml(archiveName)}</code>\n\n` +
    `Downloadable: ${partitionCount(safeParts.length)}`;

  if (blockedParts.length > 0) {
    const blockedNames = blockedParts
      .map((p) => `${escapeHtml(p.name)} (${formatPartitionSize(p.size)})`)
      .join(', ');
    text += `\n\n<blockquote expandable><b>Over the 128 MiB extraction limit</b>\n${blockedNames}</blockquote>`;
  }

  if (safeParts.length > 0) {
    text +=
      `\n\nTap a partition to download it, or run\n` +
      `<code>${escapeHtml(prefix)}dump lk boot vendor_boot &lt;url&gt;</code>`;
  }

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
  readonly description = 'Extracts partition images from Android OTA archives';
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
  ): Promise<{ fileName: string; fileId?: string; messageId?: number; caption: string } | null> {
    if (partition.size > MAX_PARTITION_RAW_BYTES) {
      await ctx.api.sendMessage(
        chatId,
        statusLine(
          'fail',
          `${partition.name} is ${formatPartitionSize(partition.size)}, over the 128 MiB extraction limit`
        ),
        {
          parse_mode: 'HTML',
          reply_parameters: replyToMessageId ? { message_id: replyToMessageId } : undefined,
        }
      );
      return null;
    }

    await ctx.api.sendChatAction(chatId, 'upload_document').catch(() => {});

    const dumpApiUrl = ctx.env?.DUMP_API_URL;
    if (dumpApiUrl) {
      const apiRes = await fetch(dumpApiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(ctx.env?.DUMP_API_SECRET ? { 'x-dump-secret': ctx.env.DUMP_API_SECRET } : {}),
        },
        body: JSON.stringify({
          url: manifest.url,
          dataStart: manifest.dataStart,
          blockSize: manifest.blockSize,
          partition,
          chatId,
          replyToMessageId,
        }),
      });
      const apiJson = (await apiRes.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        fileName?: string;
        fileId?: string;
        messageId?: number;
        caption?: string;
      };
      if (!apiRes.ok || !apiJson.ok) {
        throw new Error(apiJson.error || `Vercel dump API failed (HTTP ${apiRes.status})`);
      }
      return {
        fileName: apiJson.fileName || `${partition.name}.img`,
        fileId: apiJson.fileId,
        messageId: apiJson.messageId,
        caption: apiJson.caption || '',
      };
    }

    const useGzip = partition.size > TELEGRAM_RAW_LIMIT_BYTES;
    const fileName = useGzip ? `${partition.name}.img.gz` : `${partition.name}.img`;
    const bytes = await extractPartitionBytes(manifest, partition, useGzip);
    const archiveName = manifest.url.split('/').pop()?.split('?')[0] || 'ota.zip';
    const caption = renderDumpCaption(
      fileName,
      archiveName,
      partition,
      useGzip ? bytes.length : undefined
    );

    const sent = await ctx.api.sendDocument(chatId, new InputFile(bytes, fileName), {
      caption,
      parse_mode: 'HTML',
      reply_parameters: replyToMessageId ? { message_id: replyToMessageId } : undefined,
    });
    return {
      fileName,
      fileId: sent.document?.file_id,
      messageId: sent.message_id,
      caption,
    };
  }

  private async trySendGuestDirect(
    ctx: BotContext,
    manifest: PayloadManifest,
    part: PayloadPartition,
    dmChatId: number | string
  ): Promise<boolean> {
    const uploaded = await this.sendExtractedPartition(ctx, manifest, part, dmChatId);
    if (!uploaded?.fileId) return false;
    try {
      await ctx.answerGuestQuery({
        type: 'document',
        id: `guest_doc_${Date.now()}`,
        title: uploaded.fileName,
        document_file_id: uploaded.fileId,
        caption: uploaded.caption,
        parse_mode: 'HTML',
      });
      if (uploaded.messageId) {
        await ctx.api.deleteMessage(dmChatId, uploaded.messageId).catch(() => {});
      }
      return true;
    } catch {
      return false;
    }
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
            `<b>OTA payload</b>\n\n` +
              `<blockquote expandable>` +
              `<b>Usage</b>\n` +
              `• <code>${escapeHtml(ctx.prefix)}dump &lt;ota_zip_url&gt;</code> — pick partitions from buttons\n` +
              `• <code>${escapeHtml(ctx.prefix)}dump lk boot vendor_boot &lt;ota_zip_url&gt;</code> — download directly` +
              `</blockquote>`
          );
          return;
        }

        const chatId = getChatId(ctx);
        const isGuest = Boolean(ctx.isGuest || isGuestMode(ctx));
        const statusMsg = !isGuest
          ? await ctx.respond('Reading the OTA payload manifest')
          : undefined;

        let manifest: PayloadManifest;
        try {
          manifest = await parsePayloadManifest(parsed.url);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await ctx.respond(renderDumpFailure('Could not read the OTA payload', msg));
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

        const targetChatId = chatId ?? ctx.from?.id;
        if (!targetChatId) {
          await ctx.respond(statusLine('fail', 'No chat available for file delivery'));
          return;
        }

        const replyId = chatId ? ctx.msg?.message_id : undefined;
        if (isGuest && !chatId && parsed.partitions.length === 1) {
          const part = manifest.partitions.find(
            (p) => p.name.toLowerCase() === parsed.partitions[0]
          );
          if (part && (await this.trySendGuestDirect(ctx, manifest, part, targetChatId))) {
            return;
          }
        }
        let sentCount = 0;
        for (const reqName of parsed.partitions) {
          const part = manifest.partitions.find((p) => p.name.toLowerCase() === reqName);
          if (!part) {
            await ctx.api.sendMessage(
              targetChatId,
              statusLine('warn', `${reqName} was not found in payload.bin`),
              { parse_mode: 'HTML' }
            );
            continue;
          }
          try {
            const sent = await this.sendExtractedPartition(
              ctx,
              manifest,
              part,
              targetChatId,
              replyId
            );
            if (sent) sentCount++;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            logger.error({ err, partition: part.name }, 'failed to extract partition');
            await ctx.api.sendMessage(
              targetChatId,
              renderDumpFailure(`Could not extract ${part.name}`, msg),
              { parse_mode: 'HTML' }
            );
          }
        }
        if (isGuest && !chatId) {
          await ctx.respond(renderDumpDelivery(sentCount, ctx.me?.username || 'deltaxapp'));
        }
      },
      {
        description: 'Extract partition images from an Android OTA ZIP',
        usage: '[partitions...] <ota_zip_url>',
        aliases: ['ota', 'payload'],
      }
    );

    this.on('guest_message:text', async (ctx: BotContext) => {
      if (ctx.guest?.kind === 'command' || ctx.guest?.kind === 'url') return;
      const rawText = ctx.msg?.text || ctx.message?.text || '';
      if (!/https?:\/\/\S+\.zip(?:\?\S*)?/i.test(rawText)) return;

      const parsed = parseDumpArgs(rawText.replace(/^@\w+\s*/i, ''));
      if (!parsed.url) return;

      try {
        const manifest = await parsePayloadManifest(parsed.url);
        const sid = generateSessionId();
        await this.saveSession(ctx, { id: sid, manifest, createdAt: Date.now() });

        if (!parsed.listOnly && parsed.partitions.length > 0 && ctx.from?.id) {
          if (parsed.partitions.length === 1) {
            const part = manifest.partitions.find(
              (p) => p.name.toLowerCase() === parsed.partitions[0]
            );
            if (part && (await this.trySendGuestDirect(ctx, manifest, part, ctx.from.id))) {
              return;
            }
          }
          let sentCount = 0;
          for (const reqName of parsed.partitions) {
            const part = manifest.partitions.find((p) => p.name.toLowerCase() === reqName);
            if (!part) continue;
            const sent = await this.sendExtractedPartition(ctx, manifest, part, ctx.from.id);
            if (sent) sentCount++;
          }
          await ctx.answerGuestQuery({
            type: 'article',
            id: `guest_dump_sent_${Date.now()}`,
            title: sentCount > 0 ? `Sent ${partitionCount(sentCount)}` : 'No partitions sent',
            description: parsed.partitions.join(', '),
            input_message_content: {
              message_text: renderDumpDelivery(sentCount, ctx.me?.username || 'deltaxapp'),
              parse_mode: 'HTML',
            },
          });
          return;
        }

        const prefix = await PrefixService.getGuestPrefix(ctx.env);
        const { text, keyboard } = renderDumpMenu(sid, manifest, 1, prefix, true);
        await ctx.answerGuestQuery({
          type: 'article',
          id: `guest_dump_${Date.now()}`,
          title: 'OTA payload',
          description: `${partitionCount(manifest.partitions.length)} found`,
          input_message_content: {
            message_text: text,
            parse_mode: 'HTML',
          },
          reply_markup: keyboard,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await ctx.answerGuestQuery({
          type: 'article',
          id: `guest_dump_err_${Date.now()}`,
          title: 'Could not read the OTA payload',
          description: msg.slice(0, 100),
          input_message_content: {
            message_text: renderDumpFailure('Could not read the OTA payload', msg),
            parse_mode: 'HTML',
          },
        });
      }
    });

    // Answer callback queries concurrently
    this.callbackQuery(/^dump:(?!noop)/).fork(async (ctx: BotContext) => {
      await ctx.answerCallbackQuery().catch(() => {});
    });

    this.callbackQuery(/^dump:noop:(\d+):(\d+)$/).fork(async (ctx: BotContext) => {
      const match = ctx.callbackQuery?.data?.match(/^dump:noop:(\d+):(\d+)$/);
      const text = match ? `Page ${match[1]} of ${match[2]}` : 'Current page';
      await ctx.answerCallbackQuery({ text }).catch(() => {});
    });

    this.callbackQuery(/^dump:page:([^:]+):(\d+)$/, async (ctx: BotContext) => {
      const match = ctx.callbackQuery?.data?.match(/^dump:page:([^:]+):(\d+)$/);
      if (!match) return;
      const [, sid, pageStr] = match;
      const session = await this.getSession(ctx, sid);
      if (!session) {
        await ctx.answerCallbackQuery({ text: SESSION_EXPIRED, show_alert: true }).catch(() => {});
        return;
      }

      const isGuest = Boolean(ctx.callbackQuery?.inline_message_id || isGuestMode(ctx));
      const prefix = isGuest
        ? await PrefixService.getGuestPrefix(ctx.env)
        : await PrefixService.getBotPrefix(ctx.env);
      const { text, keyboard } = renderDumpMenu(
        sid,
        session.manifest,
        parseInt(pageStr, 10) || 1,
        prefix,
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
      const targetChatId = chatId ?? ctx.from?.id;
      if (!session || !targetChatId) {
        await ctx.answerCallbackQuery({ text: SESSION_EXPIRED, show_alert: true }).catch(() => {});
        return;
      }

      const part = session.manifest.partitions.find((p) => p.name === partName);
      if (!part) return;

      const replyId = chatId ? ctx.callbackQuery?.message?.message_id : undefined;
      try {
        await this.sendExtractedPartition(ctx, session.manifest, part, targetChatId, replyId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error({ err, partition: partName }, 'callback partition extract failed');
        await ctx.api.sendMessage(
          targetChatId,
          renderDumpFailure(`Could not extract ${partName}`, msg),
          { parse_mode: 'HTML' }
        );
      }
    });

    this.callbackQuery('dump:close', async (ctx: BotContext) => {
      await ctx.deleteMessage().catch(() => {});
    });
  }
}
