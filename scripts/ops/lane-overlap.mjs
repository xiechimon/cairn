import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const DAY = 24 * 60 * 60 * 1000;

export function overlaps({ ownFiles, landedSubjects, heads, now = Date.now() }) {
  const own = new Set(ownFiles);
  return heads
    .filter(({ date }) => now - Date.parse(date) < DAY)
    .filter(({ subjects }) => subjects.some((subject) => !landedSubjects.has(subject)))
    .map(({ ref, sha, files }) => ({ ref, sha, files: files.filter((file) => own.has(file)) }))
    .filter(({ files }) => files.length > 0);
}

export function formatOverlap({ ref, sha, files }) {
  const lane = ref.replace(/^refs\/heads\//, '');
  const shown = files.slice(0, 5).join(', ');
  const more = files.length > 5 ? ` and ${files.length - 5} more` : '';
  return `[preflight] heads up: ${lane} (${sha.slice(0, 9)}) also changes ${shown}${more}; whichever lands second rebases onto the other, so check with that lane now`;
}

export async function laneOverlaps({ repo, cwd, ownRef, ownSha, ownFiles }) {
  const git = async (args) => (await run('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 })).stdout;
  const listed = (
    await git(['ls-remote', 'origin', 'refs/heads/preflight/*', 'refs/heads/enqueue/*'])
  )
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(/\s+/))
    .filter(([sha, ref]) => sha !== ownSha && ref !== `refs/heads/${ownRef}`);
  const landedSubjects = new Set(
    (await git(['log', '-500', '--format=%s', 'origin/main'])).split('\n'),
  );
  const heads = await Promise.all(
    listed.map(async ([sha, ref]) => {
      const { stdout } = await run(
        'gh',
        [
          'api',
          `repos/${repo}/compare/main...${sha}`,
          '--jq',
          '{files: [.files[].filename], subjects: [.commits[].commit.message | split("\\n")[0]], date: (.commits[-1].commit.committer.date // "1970-01-01T00:00:00Z")}',
        ],
        { cwd, maxBuffer: 16 * 1024 * 1024, timeout: 20_000 },
      );
      return { ref, sha, ...JSON.parse(stdout) };
    }),
  );
  return overlaps({ ownFiles, landedSubjects, heads });
}
