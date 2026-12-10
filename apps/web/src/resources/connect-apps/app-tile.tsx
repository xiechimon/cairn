import { cn } from 'cn';
import { useState } from 'react';
import { McpConnectorIcon } from '../mcp-connector-icon.js';

function monogramOf(name: string): string {
  const parts = name
    .trim()
    .split(/[\s_-]+/)
    .filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]?.[0] ?? ''}${parts[1]?.[0] ?? ''}`.toUpperCase();
  }
  return name.trim().slice(0, 2).toUpperCase() || '?';
}

const failedLogoUrls = new Set<string>();

/** 36px rounded icon tile with native brand SVG, remote/Composio logo, or monogram fallback. */
export function AppTile({
  name,
  catalogId,
  logoUrl,
  isNative,
  eager = false,
  className,
}: {
  name: string;
  catalogId: string | null;
  logoUrl: string | null;
  isNative?: boolean;
  eager?: boolean;
  className?: string;
}) {
  const [imgFailed, setImgFailed] = useState(
    () => logoUrl !== null && logoUrl !== '' && failedLogoUrls.has(logoUrl),
  );

  return (
    <span
      aria-hidden
      className={cn(
        'flex size-9 flex-none items-center justify-center overflow-hidden rounded-(--radius-control) border border-border bg-card',
        className,
      )}
    >
      {isNative && catalogId !== null ? (
        <McpConnectorIcon catalogId={catalogId} />
      ) : logoUrl !== null && logoUrl !== '' && !imgFailed ? (
        <img
          src={logoUrl}
          alt=""
          loading={eager ? 'eager' : 'lazy'}
          decoding={eager ? 'sync' : 'async'}
          className="aspect-square size-6 object-contain"
          onError={() => {
            failedLogoUrls.add(logoUrl);
            setImgFailed(true);
          }}
        />
      ) : (
        <span className="text-caption font-semibold text-content-secondary">
          {monogramOf(name)}
        </span>
      )}
    </span>
  );
}
