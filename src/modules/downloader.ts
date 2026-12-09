import { InlineKeyboard } from 'grammy';
import { BaseModule, type CommandContext } from '../core';
import { escapeHtml, stripHtml, unescapeHtml } from '../html';
import type { BotContext } from '../types';
import {
  formatCount,
  getChatId,
  buildGuestMediaContainer,
  chunkMediaItems,
  createTelegramAlbum,
  truncateCaption,
  findSupportedUrl,
  extractMedia,
  extractDownloadTarget,
  isGuestMode,
  statusLine,
  type ExtractedResult,
  logger,
} from '../utils';

/**
 * DownloaderModule handles media extraction and downloads for Instagram, TikTok, and X.
 * Registers /dl, /download, and handles guest URL messages.
 */
export class DownloaderModule extends BaseModule {
  readonly id = 'downloader';
  readonly name = 'Downloader';
  readonly description = 'Downloads media from Instagram, TikTok and X';
  readonly version = '1.0.0';

  public setup(): void {
    this.command(
      ['dl', 'download'],
      async (ctx: CommandContext) => {
        const target = extractDownloadTarget(
          ctx.input,
          ctx.replyMsg,
          ctx.prefix,
          ctx.msg?.entities
        );
        if (!target) {
          const usageMsg =
            `<b>Download media</b>\n` +
            `<code>${escapeHtml(ctx.prefix)}dl &lt;url&gt;</code>\n\n` +
            `<blockquote expandable>` +
            `<b>Platforms</b>\n` +
            `• Instagram — reels, posts, carousels\n` +
            `• TikTok — videos, photo slides\n` +
            `• X — videos, GIFs, photos\n\n` +
            `Send the link on its own, or reply to a message that contains it` +
            `</blockquote>`;
          await ctx.respond(usageMsg);
          return;
        }

        await this.handleDownload(ctx, target.url, target.platform);
      },
      {
        description: 'Download media from Instagram, TikTok or X',
        usage: '<url>',
      }
    );

    this.on('message:text', async (ctx: BotContext) => {
      if (ctx.chat?.type === 'private') {
        const text = ctx.message?.text || '';
        if (text.startsWith('/')) return;

        const detected = findSupportedUrl(text);
        if (detected) {
          await this.handleDownload(ctx, detected.url, detected.platform);
        }
      }
    });

    this.on('guest_message:text', async (ctx: BotContext) => {
      if (ctx.guest?.kind === 'url') {
        await this.handleDownload(ctx, ctx.guest.url, ctx.guest.platform);
      }
    });
  }

  /**
   * Unified media processor and uploader:
   * Supports native multi-item Telegram albums (sendMediaGroup) for carousels & slides
   * across direct chat and group chats.
   */
  private async handleDownload(
    ctx: BotContext,
    url: string,
    platform: 'instagram' | 'tiktok' | 'twitter'
  ): Promise<void> {
    const platformLabel =
      platform === 'instagram' ? 'Instagram' : platform === 'tiktok' ? 'TikTok' : 'X (Twitter)';

    const chatId = getChatId(ctx);

    const replyMessageId = ctx.msg?.message_id;
    const isGuestQuery = Boolean(
      (ctx as unknown as { isGuest?: boolean }).isGuest || ctx.guest || isGuestMode(ctx)
    );

    if (chatId) {
      await ctx.api.sendChatAction(chatId, 'upload_video').catch(() => {});
    }

    let result: ExtractedResult | null = null;
    try {
      result = await extractMedia(url);
    } catch (err) {
      logger.error({ err, platform }, 'failed to extract media');
    }

    if (!result || result.items.length === 0) {
      const reason = 'The post may be private, deleted or restricted by the platform';
      const errorMsg =
        statusLine('fail', `Could not download media from ${platformLabel}`) + `\n\n${reason}`;

      if (isGuestQuery) {
        await ctx
          .answerGuestQuery({
            type: 'article',
            id: `guest_err_${Date.now()}`,
            title: `No ${platformLabel} media`,
            description: reason,
            input_message_content: {
              message_text: errorMsg,
              parse_mode: 'HTML',
            },
          })
          .catch(() => {});
      } else if (chatId) {
        await ctx.api
          .sendMessage(chatId, errorMsg, {
            parse_mode: 'HTML',
            reply_parameters: replyMessageId ? { message_id: replyMessageId } : undefined,
          })
          .catch(() => {});
      }
      return;
    }

    const metrics: string[] = [];
    const stats = result.stats || {};
    if (stats.views !== undefined && stats.views !== null && stats.views !== 0) {
      metrics.push(`views ${formatCount(stats.views)}`);
    }
    if (stats.likes !== undefined && stats.likes !== null && stats.likes !== 0) {
      metrics.push(`likes ${formatCount(stats.likes)}`);
    }
    if (stats.comments !== undefined && stats.comments !== null && stats.comments !== 0) {
      metrics.push(`comments ${formatCount(stats.comments)}`);
    }
    if (stats.shares !== undefined && stats.shares !== null && stats.shares !== 0) {
      metrics.push(`shares ${formatCount(stats.shares)}`);
    }
    const metricsLine = metrics.length ? `<code>${escapeHtml(metrics.join(' · '))}</code>` : '';

    const cleanCaption = result.caption ? unescapeHtml(stripHtml(result.caption)).trim() : '';

    const authorName = result.author?.username
      ? result.author.username.startsWith('@')
        ? result.author.username
        : `@${result.author.username}`
      : result.author?.name;
    const authorLine = authorName ? `By ${escapeHtml(authorName)}` : '';
    const brandLine = '<a href="https://t.me/deltadiscuss">© DeltaxApps</a>';

    const buildStandardCaption = (bodyText: string) => {
      const parts: string[] = [];
      if (metricsLine) parts.push(metricsLine);
      if (bodyText) {
        parts.push(`<blockquote expandable>${escapeHtml(bodyText)}</blockquote>`);
      }
      if (authorLine) parts.push(authorLine);
      parts.push(`<blockquote>${brandLine}</blockquote>`);

      return parts.join('\n\n');
    };

    const buttonText = result.isLiveStream ? 'Open TikTok live page' : 'Open original post';

    if (isGuestQuery) {
      const blocks: string[] = [];

      if (metricsLine) {
        blocks.push(`<p>${metricsLine}</p>`);
      }

      if (cleanCaption) {
        const formattedLines = escapeHtml(cleanCaption).replace(/\r?\n/g, '<br/>');
        blocks.push(`<blockquote expandable>${formattedLines}</blockquote>`);
      }

      if (authorLine) {
        blocks.push(`<p>${authorLine}</p>`);
      }

      blocks.push(`<blockquote>${brandLine}</blockquote>`);

      const mediaContainer = buildGuestMediaContainer(result.items);
      const buttonRow = `<tg-button-row align="center">\n  <tg-button type="url" style="primary" url="${escapeHtml(url)}">${buttonText}</tg-button>\n</tg-button-row>`;
      const richHtml = [mediaContainer, ...blocks, buttonRow].join('\n\n');

      await ctx.answerGuestQuery({
        type: 'article',
        id: `guest_${Date.now()}`,
        title: result.isLiveStream
          ? `TikTok live stream${result.author?.name ? `: ${result.author.name}` : ''}`
          : `${platformLabel} ${result.items.length > 1 ? `slideshow (${result.items.length} items)` : 'media'}`,
        thumbnail_url: result.items[0].thumbnailUrl || result.items[0].url,
        input_message_content: {
          rich_message: {
            html: richHtml,
          },
        },
      });
      return;
    }

    // Truncate cleanly for 1024-character caption limit in standard Telegram chats
    const overhead =
      (metricsLine ? metricsLine.length + 2 : 0) +
      (authorLine ? authorLine.length + 2 : 0) +
      brandLine.length +
      95;
    const standardBody = truncateCaption(cleanCaption, 1024, overhead);

    const caption = buildStandardCaption(standardBody);
    const keyboard = new InlineKeyboard().url(buttonText, url);

    try {
      if (!chatId) {
        throw new Error('No target chatId found');
      }

      if (result.items.length === 1) {
        const item = result.items[0];
        if (item.type === 'video') {
          await ctx.api.sendVideo(chatId, item.url, {
            caption,
            parse_mode: 'HTML',
            reply_markup: keyboard,
            reply_parameters: replyMessageId ? { message_id: replyMessageId } : undefined,
          });
        } else {
          await ctx.api.sendPhoto(chatId, item.url, {
            caption,
            parse_mode: 'HTML',
            reply_markup: keyboard,
            reply_parameters: replyMessageId ? { message_id: replyMessageId } : undefined,
          });
        }
      } else {
        // Telegram sendMediaGroup supports albums between 2 and 10 items
        const chunks = chunkMediaItems(result.items, 10);
        for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
          const chunk = chunks[chunkIdx];

          if (chunk.length === 1) {
            // Standalone leftover item
            const item = chunk[0];
            if (item.type === 'video') {
              await ctx.api.sendVideo(chatId, item.url);
            } else {
              await ctx.api.sendPhoto(chatId, item.url);
            }
          } else {
            const group = createTelegramAlbum(chunk, caption, chunkIdx === 0);

            await ctx.api.sendMediaGroup(chatId, group, {
              reply_parameters:
                chunkIdx === 0 && replyMessageId ? { message_id: replyMessageId } : undefined,
            });
          }
        }
      }
    } catch (sendErr) {
      logger.warn({ err: sendErr, platform }, 'direct media upload failed, attempting fallback');

      // Fallback for regular chat if Telegram server cannot download the media directly
      if (chatId) {
        const downloadLinksHtml = result.items
          .map(
            (it, idx) =>
              `• <a href="${escapeHtml(it.url)}">${it.type === 'video' ? 'Video' : 'Photo'} ${idx + 1}</a>`
          )
          .join('\n');

        const fallbackMsg =
          statusLine('warn', `Could not send ${platformLabel} media as an attachment`) +
          `\n\n${buildStandardCaption(standardBody)}\n\n` +
          `<b>Download links</b>\n${downloadLinksHtml}`;

        await ctx.api
          .sendMessage(chatId, fallbackMsg, {
            parse_mode: 'HTML',
            reply_markup: keyboard,
            reply_parameters: replyMessageId ? { message_id: replyMessageId } : undefined,
          })
          .catch(() => {});
      }
    }
  }
}
