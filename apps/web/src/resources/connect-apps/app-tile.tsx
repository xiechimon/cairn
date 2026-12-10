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

/** 36px rounded icon tile with native brand SVG, remote/Composio logo, or monogram fallback. */
export function AppTile({
  name,
  catalogId,
  logoUrl,
  isNative,
  className,
}: {
  name: string;
  catalogId: string | null;
  logoUrl: string | null;
  isNative?: boolean;
  className?: string;
}) {
  const [imgFailed, setImgFailed] = useState(false);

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
          loading="lazy"
          className="aspect-square size-6 object-contain"
          onError={() => setImgFailed(true)}
        />
      ) : (
        <span className="text-caption font-semibold text-content-secondary">
          {monogramOf(name)}
        </span>
      )}
    </span>
  );
}
