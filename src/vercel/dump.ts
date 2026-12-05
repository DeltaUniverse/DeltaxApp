/**
 * Copyright (c) 2026 Deltax App
 * Licensed under the MIT License.
 * See LICENSE in the project root for license information.
 */

import {
  extractPartitionBytes,
  MAX_PARTITION_RAW_BYTES,
  TELEGRAM_RAW_LIMIT_BYTES,
  type PayloadManifest,
  type PayloadPartition,
} from '../utils/extractors/payload';

interface DumpRequestBody {
  url: string;
  dataStart: number;
  blockSize: number;
  partition: PayloadPartition;
  chatId: number | string;
  replyToMessageId?: number;
}

function getNodeEnv(): Record<string, string | undefined> {
  const g = globalThis as unknown as {
    process?: { env?: Record<string, string | undefined> };
  };
  return g.process?.env || {};
}

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export async function POST(request: Request): Promise<Response> {
  const env = getNodeEnv();
  const expectedSecret = env.DUMP_API_SECRET;
  const providedSecret = request.headers.get('x-dump-secret');
  if (!expectedSecret || providedSecret !== expectedSecret) {
    return jsonResponse(401, { ok: false, error: 'Unauthorized' });
  }

  const botToken = env.BOT_TOKEN;
  if (!botToken) {
    return jsonResponse(500, { ok: false, error: 'BOT_TOKEN is not configured on Vercel' });
  }

  let body: DumpRequestBody;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(400, { ok: false, error: 'Invalid JSON body' });
  }

  const { url, dataStart, blockSize, partition, chatId, replyToMessageId } = body;
  if (!url || !partition?.name || !chatId) {
    return jsonResponse(400, { ok: false, error: 'Missing required fields' });
  }

  if (partition.size > MAX_PARTITION_RAW_BYTES) {
    return jsonResponse(413, {
      ok: false,
      error: `Partition "${partition.name}" exceeds 128 MB limit`,
    });
  }

  try {
    const manifest: PayloadManifest = {
      url,
      totalZipSize: 0,
      payloadStart: 0,
      dataStart,
      blockSize,
      partitions: [partition],
    };

    const useGzip = partition.size > TELEGRAM_RAW_LIMIT_BYTES;
    const fileName = useGzip ? `${partition.name}.img.gz` : `${partition.name}.img`;
    const bytes = await extractPartitionBytes(manifest, partition, useGzip);
    const romName = url.split('/').pop()?.split('?')[0] || 'ota.zip';

    const sizeLine = useGzip
      ? `<code>${(partition.size / (1024 * 1024)).toFixed(2)} MB</code> → <code>${(bytes.length / (1024 * 1024)).toFixed(2)} MB</code> (gzip)`
      : `<code>${(partition.size / (1024 * 1024)).toFixed(2)} MB</code>`;

    const caption =
      `<b>${fileName}</b>\n\n` +
      `• <b>Partition:</b> <code>${partition.name}</code>\n` +
      `• <b>Size:</b> ${sizeLine}\n` +
      `• <b>ROM:</b> <code>${romName}</code>`;

    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('caption', caption);
    form.append('parse_mode', 'HTML');
    if (replyToMessageId) {
      form.append('reply_parameters', JSON.stringify({ message_id: replyToMessageId }));
    }
    form.append('document', new Blob([bytes], { type: 'application/octet-stream' }), fileName);

    const tgRes = await fetch(`https://api.telegram.org/bot${botToken}/sendDocument`, {
      method: 'POST',
      body: form,
    });
    const tgJson = await tgRes.json<{
      ok: boolean;
      description?: string;
      result?: { message_id?: number; document?: { file_id?: string } };
    }>();
    if (!tgRes.ok || !tgJson.ok) {
      throw new Error(tgJson.description || `Telegram sendDocument failed (${tgRes.status})`);
    }

    return jsonResponse(200, {
      ok: true,
      fileName,
      bytes: bytes.length,
      fileId: tgJson.result?.document?.file_id,
      messageId: tgJson.result?.message_id,
      caption,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return jsonResponse(500, { ok: false, error: msg });
  }
}
