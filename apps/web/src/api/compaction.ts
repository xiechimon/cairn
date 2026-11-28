import { api } from './client.js';

export interface CompactionSegmentMessage {
  id: string;
  role: string;
  text: string;
  createdAt: number;
}

export interface CompactionSegmentPage {
  messages: CompactionSegmentMessage[];
  truncated: boolean;
  nextBefore: string | null;
}

export async function fetchCompactionSegment(input: {
  teamId: string;
  threadId: string;
  markerId: string;
  before?: string;
}): Promise<CompactionSegmentPage> {
  const path = [
    '/api/teams',
    encodeURIComponent(input.teamId),
    'chief',
    'threads',
    encodeURIComponent(input.threadId),
    'compactions',
    encodeURIComponent(input.markerId),
  ].join('/');
  return api.get<CompactionSegmentPage>(
    input.before === undefined ? path : `${path}?before=${encodeURIComponent(input.before)}`,
  );
}
