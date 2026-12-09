/**
 * Copyright (c) 2026 Deltax App
 * Licensed under the MIT License.
 * See LICENSE in the project root for license information.
 */

import { escapeHtml } from './escape_html';
import type { PayloadPartition } from './extractors/payload';

export function formatPartitionSize(bytes: number): string {
  const mebibytes = Number((bytes / (1024 * 1024)).toFixed(2));
  return `${mebibytes} MiB`;
}

export function renderDumpCaption(
  fileName: string,
  archiveName: string,
  partition: Pick<PayloadPartition, 'name' | 'size'>,
  compressedSize?: number
): string {
  const size = formatPartitionSize(partition.size);
  const sizeLine =
    compressedSize === undefined ? size : `${size} → ${formatPartitionSize(compressedSize)} (gzip)`;

  return (
    `<b>${escapeHtml(fileName)}</b>\n\n` +
    `Partition: <code>${escapeHtml(partition.name)}</code>\n` +
    `Size: <code>${escapeHtml(sizeLine)}</code>\n` +
    `Archive: <code>${escapeHtml(archiveName)}</code>`
  );
}
