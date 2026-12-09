import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const TOKEN = '123456789:AAFakeTokenForTest123456789';
const BOT_USER = { id: 123456789, is_bot: true, first_name: 'Delta', username: 'deltaxapp' };
const CALLER = { id: 123456, is_bot: false, first_name: 'Tester' };

describe('Deltax App - Serverless Telegram Bot Worker', () => {
  let worker;
  let nextUpdateId = 1003;
  const apiCalls = [];

  before(async () => {
    execSync('npm run build', { cwd: rootDir, stdio: 'pipe' });
    const distFile = path.resolve(rootDir, 'dist/index.js');
    const module = await import(`${distFile}?t=${Date.now()}`);
    worker = module.default;

    module.getBotServer(TOKEN).bot.api.config.use(async (_prev, method, payload) => {
      apiCalls.push({ method, payload });
      if (method === 'getMe') return { ok: true, result: BOT_USER };
      if (method === 'answerGuestQuery') {
        return { ok: true, result: { inline_message_id: 'test_inline_message' } };
      }
      if (method === 'sendMessage') {
        return { ok: true, result: { message_id: 1, chat: { id: payload.chat_id } } };
      }
      if (method === 'sendChatAction') return { ok: true, result: true };
      throw new Error(`Unexpected Telegram API call: ${method}`);
    });
  });

  async function postMessage(text, { isGuest = false, isOwner = false } = {}) {
    const firstCall = apiCalls.length;
    const updateId = nextUpdateId++;
    const message = {
      message_id: updateId,
      date: Math.floor(Date.now() / 1000),
      chat: isGuest
        ? { id: -100123456789, type: 'supergroup', title: 'Community' }
        : { id: CALLER.id, type: 'private' },
      text,
      ...(isGuest
        ? { guest_query_id: `test_guest_${updateId}`, guest_bot_caller_user: CALLER }
        : { from: CALLER }),
    };
    const req = new Request('https://worker.local/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        update_id: updateId,
        [isGuest ? 'guest_message' : 'message']: message,
      }),
    });

    const pending = [];
    const res = await worker.fetch(
      req,
      { BOT_TOKEN: TOKEN, ...(isOwner ? { OWNER_ID: CALLER.id } : {}) },
      {
        waitUntil: (promise) => pending.push(promise),
        passThroughOnException: () => {},
      }
    );

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, update_id: updateId });
    assert.ok(pending.length > 0, 'Update must be processed via waitUntil');
    await Promise.all(pending);

    const replies = apiCalls
      .slice(firstCall)
      .filter(({ method }) => method === 'sendMessage' || method === 'answerGuestQuery');
    assert.equal(replies.length, 1);
    assert.equal(replies[0].method, isGuest ? 'answerGuestQuery' : 'sendMessage');
    return replies[0].payload;
  }

  test('returns 500 when BOT_TOKEN is missing', async () => {
    const req = new Request('https://worker.local/');
    const env = { BOT_TOKEN: '' };
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };

    const res = await worker.fetch(req, env, ctx);
    assert.equal(res.status, 500);

    const body = await res.json();
    assert.equal(body.error, 'Configuration Error');
  });

  test('health check returns 200 and lists auto-imported modules', async () => {
    const req = new Request('https://worker.local/health');
    const env = {
      BOT_TOKEN: '123456789:AAFakeTokenForTest123456789',
      ENVIRONMENT: 'testing',
    };
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };

    const res = await worker.fetch(req, env, ctx);
    assert.equal(res.status, 200);

    const data = await res.json();
    assert.equal(data.status, 'online');
    assert.equal(data.environment, 'testing');
    assert.ok(data.modulesCount >= 1, `Expected at least 1 module, got ${data.modulesCount}`);

    const moduleIds = data.modules.map((m) => m.id);
    assert.ok(moduleIds.includes('start'), 'Should have start module');
    assert.ok(moduleIds.includes('ai'), 'Should have ai module');
    assert.ok(moduleIds.includes('web'), 'Should have web module');
    assert.ok(moduleIds.includes('downloader'), 'Should have downloader module');
    assert.ok(moduleIds.includes('help'), 'Should have help module');
    assert.ok(moduleIds.includes('wallpaper'), 'Should have wallpaper module');
    assert.ok(moduleIds.includes('ping'), 'Should have ping module');
    assert.equal(data.isColdStart, true, 'First request on worker instance should be cold start');
  });

  test('tracks warm start on subsequent requests to the same isolate', async () => {
    const req = new Request('https://worker.local/health');
    const env = {
      BOT_TOKEN: '123456789:AAFakeTokenForTest123456789',
      ENVIRONMENT: 'testing',
    };
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };

    const res = await worker.fetch(req, env, ctx);
    assert.equal(res.status, 200);

    const data = await res.json();
    assert.equal(data.isColdStart, false, 'Subsequent request should report warm start');
  });

  test('rejects webhook request with invalid secret token', async () => {
    const req = new Request('https://worker.local/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': 'wrong-secret',
      },
      body: JSON.stringify({ update_id: 1001 }),
    });

    const env = {
      BOT_TOKEN: '123456789:AAFakeTokenForTest123456789',
      WEBHOOK_SECRET: 'my-secret-token',
    };
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };

    const res = await worker.fetch(req, env, ctx);
    assert.equal(res.status, 401);
  });

  test('accepts webhook update non-blockingly with valid secret token', async () => {
    let handledPromise;

    const req = new Request('https://worker.local/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': 'my-secret-token',
      },
      body: JSON.stringify({
        update_id: 1002,
        message: {
          message_id: 1,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 123456, type: 'private' },
          from: { id: 123456, is_bot: false, first_name: 'Tester' },
          text: '/start',
        },
      }),
    });

    const env = {
      BOT_TOKEN: '123456789:AAFakeTokenForTest123456789',
      WEBHOOK_SECRET: 'my-secret-token',
    };

    const ctx = {
      waitUntil: (p) => {
        handledPromise = p;
      },
      passThroughOnException: () => {},
    };

    const res = await worker.fetch(req, env, ctx);
    assert.equal(res.status, 200);

    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.update_id, 1002);
    assert.ok(handledPromise, 'Update must be dispatched non-blockingly via ctx.waitUntil');
    await handledPromise;
  });

  test('returns 400 for malformed JSON webhook payload', async () => {
    const req = new Request('https://worker.local/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: 'invalid-json{{{',
    });

    const env = {
      BOT_TOKEN: '123456789:AAFakeTokenForTest123456789',
    };
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };

    const res = await worker.fetch(req, env, ctx);
    assert.equal(res.status, 400);
  });

  test('/start describes Delta and keeps the add-to-group and help actions', async () => {
    const reply = await postMessage('/start');
    assert.match(reply.text, /^<b>Delta<\/b>\n/);
    assert.match(reply.text, /OTA Dump — partition images from Android updates/);
    assert.equal(reply.parse_mode, 'HTML');
    assert.deepEqual(reply.reply_markup.inline_keyboard, [
      [{ text: 'Add to group', url: 'https://t.me/deltaxapp?startgroup=new' }],
      [{ text: 'Help', callback_data: 'help:main' }],
    ]);
  });

  test('a guest mention shows how to use Delta and links to its chat', async () => {
    const { result } = await postMessage('@deltaxapp hello', { isGuest: true });
    assert.equal(result.title, 'Delta');
    assert.match(result.input_message_content.message_text, /^<b>Delta<\/b>\n/);
    assert.match(result.input_message_content.message_text, /<code>@deltaxapp \/help<\/code>/);
    assert.equal(result.input_message_content.parse_mode, 'HTML');
    assert.deepEqual(result.reply_markup.inline_keyboard, [
      [{ text: 'Open Delta', url: 'https://t.me/deltaxapp' }],
      [{ text: 'Help', callback_data: 'help:main' }],
    ]);
  });

  test('help displays the active prefix and escapes HTML in command examples', async () => {
    const change = await postMessage('/setprefix <&', { isOwner: true });
    try {
      assert.match(change.text, /^<code>ok<\/code> Prefix updated to <code>&lt;&amp;<\/code>/);

      const { result } = await postMessage('@deltaxapp <&help', { isGuest: true });
      assert.equal(result.title, 'Delta · <&help');
      assert.match(result.input_message_content.message_text, /^<b>Help<\/b>/);
      assert.match(result.input_message_content.message_text, /Modules: <code>7<\/code>/);
      assert.match(
        result.input_message_content.message_text,
        /<code>&lt;&amp;help &lt;module&gt;<\/code>/
      );
      assert.ok(!result.reply_markup.inline_keyboard.flat().some(({ text }) => text === 'Close'));

      const module = await postMessage('<&help web');
      assert.match(module.text, /^<b>Web<\/b>/);
      assert.match(module.text, /<code>&lt;&amp;ss<\/code>/);
    } finally {
      await postMessage('<&setprefix /', { isOwner: true });
    }
  });

  test('an unavailable AI reply opens with a text status', async () => {
    const reply = await postMessage('/ai What is a Cloudflare Worker?');
    assert.equal(reply.text, '<code>fail</code> Workers AI is unavailable\n\nTry again later');
    assert.equal(reply.parse_mode, 'HTML');
  });

  test('a TikTok live guest reply labels its stats and links to the live page', async (t) => {
    const url = 'https://www.tiktok.com/@creator/live';
    const fixture = {
      LiveRoom: {
        liveRoomUserInfo: {
          liveRoom: {
            title: 'Studio walkthrough',
            status: 2,
            coverUrl: 'https://example.com/cover.jpg',
            liveRoomStats: { userCount: 1200 },
          },
          user: { nickname: 'Creator', uniqueId: 'creator' },
        },
      },
    };
    t.mock.method(globalThis, 'fetch', async (input) => {
      assert.equal(String(input), url);
      return new Response(`<script id="SIGI_STATE">${JSON.stringify(fixture)}</script>`);
    });

    const { result } = await postMessage(`@deltaxapp ${url}`, { isGuest: true });
    const { html } = result.input_message_content.rich_message;
    assert.equal(result.title, 'TikTok live stream: Creator');
    assert.match(html, /<code>views 1\.2K<\/code>/);
    assert.match(html, /\[Live\] Studio walkthrough/);
    assert.match(html, /Open TikTok live page<\/tg-button>/);
  });
});
