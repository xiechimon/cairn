import type { FetchLike } from './github.js';
import { githubApiBaseUrl } from './github-api-base.js';
import { type GithubWriteToken, githubTokenFetch } from './github-token.js';

export function githubRepoRequest(
  fetchImpl: FetchLike,
  token: string,
  repo: string,
  path: string,
): Promise<Awaited<ReturnType<FetchLike>>>;
export function githubRepoRequest(
  fetchImpl: FetchLike,
  token: GithubWriteToken,
  repo: string,
  path: string,
  payload: Record<string, unknown>,
): Promise<Awaited<ReturnType<FetchLike>>>;
export async function githubRepoRequest(
  fetchImpl: FetchLike,
  token: string,
  repo: string,
  path: string,
  payload?: Record<string, unknown>,
): Promise<Awaited<ReturnType<FetchLike>>> {
  return githubTokenFetch(fetchImpl, token)(`${githubApiBaseUrl()}/repos/${repo}/${path}`, {
    method: payload === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
    },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    signal: AbortSignal.timeout(10_000),
  });
}
