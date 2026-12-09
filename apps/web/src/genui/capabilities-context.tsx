import { createContext, type ReactNode, useContext, useMemo } from 'react';

export interface GenuiCapabilitiesValue {
  readonly sessionId: string;
  readonly sendPrompt?: (prompt: string) => void;
}

/**
 * Host-provided `cairn.*` capabilities and session identity for genui surfaces.
 * `sendPrompt` becomes `cairn.sendPrompt('...')` inside the confined evaluator.
 */
export const GenuiCapabilitiesContext = createContext<GenuiCapabilitiesValue>({
  sessionId: 'default',
});

export function GenuiCapabilitiesProvider({
  sessionId,
  sendPrompt,
  children,
}: {
  sessionId: string;
  sendPrompt?: (prompt: string) => void;
  children?: ReactNode;
}) {
  const value = useMemo<GenuiCapabilitiesValue>(
    () => ({ sessionId, sendPrompt }),
    [sessionId, sendPrompt],
  );
  return (
    <GenuiCapabilitiesContext.Provider value={value}>{children}</GenuiCapabilitiesContext.Provider>
  );
}

export function useGenuiCapabilities(): GenuiCapabilitiesValue {
  return useContext(GenuiCapabilitiesContext);
}
