import { InlineKeyboard } from 'grammy';
import { BaseModule, PrefixService, type CommandContext } from '../core';
import { escapeHtml } from '../html';
import { extractTargetUrl, logger, statusLine } from '../utils';

interface MicrolinkResponse {
  status?: string;
  data?: {
    screenshot?: {
      url?: string;
    };
  };
}

/**
 * Resolves a high-quality direct screenshot image URL via Microlink with Thum.io fallback
 */
async function resolveScreenshotUrl(targetUrl: string): Promise<string> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(
      `https://api.microlink.io?url=${encodeURIComponent(targetUrl)}&screenshot=true&meta=false`,
      { signal: controller.signal }
    );
    clearTimeout(timeout);
    if (res.ok) {
      const data = await res.json<MicrolinkResponse>();
      if (data?.status === 'success' && data.data?.screenshot?.url) {
        return data.data.screenshot.url;
      }
    }
  } catch (err) {
    logger.warn({ err, targetUrl }, 'microlink api screenshot resolution failed');
  }

  // Resilient fallback: Thum.io directly renders any public URL without API key
  return `https://image.thum.io/get/width/1280/crop/800/${targetUrl}`;
}

/**
 * WebModule captures and sends full website screenshots using Microlink with Thum.io fallback.
 * Registers /ss and /web commands.
 */
export class WebModule extends BaseModule {
  readonly id = 'web';
  readonly name = 'Web';
  readonly description = 'Screenshots of public web pages';
  readonly version = '1.0.0';

  public setup(): void {
    this.command(
      ['ss', 'web'],
      async (ctx: CommandContext) => {
        const parsed = extractTargetUrl(ctx.input, ctx.replyMsg, ctx.prefix, ctx.msg?.entities);
        if (!parsed) {
          const command = escapeHtml(`${ctx.prefix}ss`);
          const username = escapeHtml(ctx.me?.username || 'deltaxapp');
          const usageMsg =
            `<b>Web screenshot</b>\n` +
            `<code>${command} &lt;url&gt;</code>\n\n` +
            `<blockquote expandable>` +
            `• To mention the bot: <code>@${username} ${command} &lt;url&gt;</code>\n` +
            `• To use a link from another message: reply with <code>${command}</code>\n\n` +
            `Example: <code>${command} example.com</code>` +
            `</blockquote>`;

          await ctx.respond(usageMsg);
          return;
        }

        const { url: targetUrl, domain } = parsed;
        const screenshotUrl = await resolveScreenshotUrl(targetUrl);

        const caption =
          `<b>Web screenshot</b>\n\n` +
          `<blockquote expandable>` +
          `Domain: <code>${escapeHtml(domain)}</code>\n` +
          `URL: <a href="${escapeHtml(targetUrl)}">${escapeHtml(targetUrl)}</a>` +
          `</blockquote>`;

        const keyboard = new InlineKeyboard().url('Open page', targetUrl);

        if (ctx.guest || ctx.isGuest) {
          await ctx
            .answerGuestQuery({
              type: 'photo',
              id: `guest_web_${Date.now()}`,
              photo_url: screenshotUrl,
              thumbnail_url: screenshotUrl,
              title: `Screenshot: ${domain}`,
              caption,
              parse_mode: 'HTML',
              reply_markup: keyboard,
            })
            .catch(async () => {
              const fallbackUrl = `https://image.thum.io/get/width/1280/crop/800/${targetUrl}`;
              await ctx
                .answerGuestQuery({
                  type: 'photo',
                  id: `guest_web_fallback_${Date.now()}`,
                  photo_url: fallbackUrl,
                  thumbnail_url: fallbackUrl,
                  title: `Screenshot: ${domain}`,
                  caption,
                  parse_mode: 'HTML',
                  reply_markup: keyboard,
                })
                .catch(() => {});
            });
          return;
        }

        const chatId = ctx.chat?.id || ctx.msg?.chat?.id;
        if (!chatId) return;

        await ctx.replyWithChatAction('upload_photo').catch(() => {});

        try {
          await ctx.api.sendPhoto(chatId, screenshotUrl, {
            caption,
            parse_mode: 'HTML',
            reply_markup: keyboard,
            reply_parameters: ctx.msg?.message_id ? { message_id: ctx.msg.message_id } : undefined,
          });
        } catch (err) {
          logger.warn({ err, screenshotUrl }, 'primary sendPhoto failed, trying fallback');
          try {
            const fallbackUrl = `https://image.thum.io/get/width/1280/crop/800/${targetUrl}`;
            await ctx.api.sendPhoto(chatId, fallbackUrl, {
              caption,
              parse_mode: 'HTML',
              reply_markup: keyboard,
              reply_parameters: ctx.msg?.message_id
                ? { message_id: ctx.msg.message_id }
                : undefined,
            });
          } catch (fallbackErr) {
            logger.error(
              { err: fallbackErr, targetUrl },
              'all screenshot delivery attempts failed'
            );
            const errorMsg =
              statusLine('fail', 'Could not deliver a screenshot for') +
              ` <code>${escapeHtml(targetUrl)}</code>\n\n` +
              `Check that the page is public and try again`;

            await ctx.respond(errorMsg);
          }
        }
      },
      {
        description: 'Take a screenshot of a web page',
        usage: '<url>',
      }
    );

    this.command(
      ['setprefix'],
      async (ctx: CommandContext) => {
        const newPrefix = ctx.args[0];
        if (!newPrefix) {
          await ctx.respond(
            `<b>Command prefix</b>\n` +
              `Current prefix: <code>${escapeHtml(ctx.prefix)}</code>\n\n` +
              `To change it: <code>${escapeHtml(ctx.prefix)}setprefix !</code>`
          );
          return;
        }

        if (newPrefix.length > 5) {
          await ctx.respond(statusLine('warn', 'The prefix must be 1 to 5 characters'));
          return;
        }

        await PrefixService.setBotPrefix(ctx.env, newPrefix);
        await PrefixService.setGuestPrefix(ctx.env, newPrefix);

        const prefix = escapeHtml(newPrefix);
        const username = escapeHtml(ctx.me?.username || 'deltaxapp');
        await ctx.respond(
          statusLine('ok', 'Prefix updated to') +
            ` <code>${prefix}</code>\n\n` +
            `• Direct and group chats: <code>${prefix}ss &lt;url&gt;</code>\n` +
            `• With a mention: <code>@${username} ${prefix}ss &lt;url&gt;</code>`
        );
      },
      {
        description: 'Set the command prefix (bot owner only)',
        usage: '<prefix>',
        ownerOnly: true,
      }
    );
  }
}
