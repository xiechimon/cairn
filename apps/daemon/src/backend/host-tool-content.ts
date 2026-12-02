import {
  COMPUTER_IMAGE_MAX_BASE64_CHARS,
  INLINE_IMAGE_MIME_BY_EXT,
  inlineImageMimeOfBytes,
  parseImageToolPayload,
} from '@cairn/shared';

const ALLOWED_IMAGE_MIMES: readonly string[] = Object.values(INLINE_IMAGE_MIME_BY_EXT);

export function hostToolContent(name: string, text: string) {
  const asText = [{ type: 'text' as const, text }];
  if (name !== 'attachment' && name !== 'read_file') return asText;
  const file = parseImageToolPayload(text, {
    extractReminder: true,
    allowedMimeTypes: ALLOWED_IMAGE_MIMES,
  });
  if (file === null) return asText;
  const { reminder } = file;
  if (file.content.length > COMPUTER_IMAGE_MAX_BASE64_CHARS) {
    return [
      {
        type: 'text' as const,
        text: `This image is too large to show here (${file.content.length} base64 characters).`,
      },
      ...(reminder !== null ? [{ type: 'text' as const, text: reminder }] : []),
    ];
  }
  const bytes = Buffer.from(file.content, 'base64');
  if (bytes.length === 0 || inlineImageMimeOfBytes(bytes) !== file.mimeType) {
    return [
      { type: 'text' as const, text: 'This attachment is not a readable image.' },
      ...(reminder !== null ? [{ type: 'text' as const, text: reminder }] : []),
    ];
  }
  return [
    {
      type: 'image' as const,
      data: file.content,
      mimeType: file.mimeType as 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp',
    },
    ...(reminder !== null ? [{ type: 'text' as const, text: reminder }] : []),
  ];
}
