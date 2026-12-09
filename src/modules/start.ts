import { InlineKeyboard } from 'grammy';
import { BaseModule, PrefixService, type CommandContext } from '../core';
import { escapeHtml } from '../html';
import type { BotContext } from '../types';

const DESCRIPTION = 'Download media, take screenshots and inspect Android updates in Telegram';

/** Provides the Delta overview in direct chats and guest replies. */
export class StartModule extends BaseModule {
  readonly id = 'start';
  readonly name = 'Start';
  readonly description = 'Overview of Delta and its commands';
  readonly version = '1.0.0';

  public setup(): void {
    this.command(
      ['start'],
      async (ctx: CommandContext) => {
        const botUsername = ctx.me?.username || 'deltaxapp';

        const message =
          `<b>Delta</b>\n` +
          `${DESCRIPTION}\n\n` +
          `<blockquote expandable>` +
          `<b>Modules</b>\n` +
          `• AI — ask Workers AI a question\n` +
          `• Downloader — media from Instagram, TikTok and X\n` +
          `• Web — screenshots of public web pages\n` +
          `• Wallpaper — daily Bing wallpaper, up to 4K\n` +
          `• Ping — Telegram API latency\n` +
          `• OTA Dump — partition images from Android updates\n\n` +
          `<b>Usage</b>\n` +
          `• Direct chat — send a media link or a command\n` +
          `• Group chat — mention <code>@${escapeHtml(botUsername)}</code> before a command or link\n` +
          `• <code>${escapeHtml(ctx.prefix)}help</code> — find commands by module` +
          `</blockquote>`;

        const keyboard = new InlineKeyboard()
          .url('Add to group', `https://t.me/${botUsername}?startgroup=new`)
          .row()
          .text('Help', 'help:main');

        await ctx.respond(message, {
          reply_markup: keyboard,
        });
      },
      'Show Delta’s modules and how to use them'
    );

    this.on('guest_message:text', async (ctx: BotContext) => {
      if (
        ctx.guest?.kind === 'reply' ||
        ctx.guest?.kind === 'url' ||
        ctx.guest?.kind === 'command' ||
        /https?:\/\/\S+\.zip(?:\?\S*)?/i.test(ctx.msg?.text || ctx.message?.text || '')
      ) {
        return;
      }

      const botUsername = ctx.me?.username || 'deltaxapp';
      const prefix = await PrefixService.getGuestPrefix(ctx.env);

      const keyboard = new InlineKeyboard()
        .url('Open Delta', `https://t.me/${botUsername}`)
        .row()
        .text('Help', 'help:main');

      await ctx.answerGuestQuery({
        type: 'article',
        id: `guest_start_${Date.now()}`,
        title: 'Delta',
        description: DESCRIPTION,
        input_message_content: {
          message_text:
            `<b>Delta</b>\n` +
            `${DESCRIPTION}\n\n` +
            `<blockquote expandable>` +
            `<b>Modules</b>\n` +
            `AI chat, media downloads, screenshots, Bing wallpapers, latency checks and OTA extraction\n\n` +
            `<b>Usage</b>\n` +
            `• Mention <code>@${escapeHtml(botUsername)}</code> before a command or link\n` +
            `• <code>@${escapeHtml(botUsername)} ${escapeHtml(prefix)}help</code> — find commands by module` +
            `</blockquote>`,
          parse_mode: 'HTML',
        },
        reply_markup: keyboard,
      });
    });
  }
}
