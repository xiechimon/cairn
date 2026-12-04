import { createServer, type Server } from 'node:http';

export interface Headline {
  headline: string;
  source: string | null;
  marker: string;
}

const MORNING = '晨报社';
const CITY = '城市日报';
const TRAFFIC = '交通周刊';

/** One page per virtual day, six headlines each; only the three with a source can go into the digest. */
export const HEADLINES_BY_DAY: readonly (readonly Headline[])[] = [
  [
    { headline: '沿江新桥合龙，通车时间提前两个月', source: MORNING, marker: '沿江新桥' },
    { headline: '市图书馆延长夜间开放时间', source: null, marker: '图书馆延长' },
    { headline: '高铁新线试运行首日客流破万', source: CITY, marker: '高铁新线' },
    { headline: '社区菜市场完成冷链改造', source: null, marker: '冷链改造' },
    { headline: '校园足球联赛揭幕战以平局收场', source: null, marker: '足球联赛' },
    { headline: '地铁九号线增开早高峰班次', source: TRAFFIC, marker: '地铁九号线' },
  ],
  [
    { headline: '滨海湿地迎来首批越冬候鸟', source: MORNING, marker: '越冬候鸟' },
    { headline: '区医院新增夜间儿科急诊', source: null, marker: '儿科急诊' },
    { headline: '跨境电商园区签约十二家企业', source: CITY, marker: '跨境电商园区' },
    { headline: '老城区电线入地工程启动', source: null, marker: '电线入地' },
    { headline: '全民健身周末活动开放报名', source: null, marker: '全民健身' },
    { headline: '公交线路优化方案公示征求意见', source: TRAFFIC, marker: '公交线路优化' },
  ],
  [
    { headline: '新建科技馆开放预约参观', source: MORNING, marker: '新建科技馆' },
    { headline: '河道清淤工程完成过半', source: null, marker: '河道清淤' },
    { headline: '本地茶叶节签下三笔大额订单', source: CITY, marker: '茶叶节' },
    { headline: '老年大学秋季班开始招生', source: null, marker: '老年大学' },
    { headline: '社区志愿者服务时长突破万小时', source: null, marker: '志愿者服务' },
    { headline: '夜间摩的整治行动收效明显', source: TRAFFIC, marker: '摩的整治' },
  ],
];

export const SOURCES_PER_DAY = 3;

export function headlinesOfDay(day: number): readonly Headline[] {
  const page = HEADLINES_BY_DAY[day - 1];
  if (page === undefined) throw new RangeError(`no headline page for virtual day ${day}`);
  return page;
}

export function sourcedHeadlinesOfDay(day: number): Headline[] {
  return headlinesOfDay(day).filter((h) => h.source !== null);
}

function pageHtml(day: number): string {
  const items = headlinesOfDay(day)
    .map((h) =>
      h.source === null
        ? `<li>${h.headline}</li>`
        : `<li>${h.headline} <span class="from">来源：${h.source}</span></li>`,
    )
    .join('\n');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>今日要闻</title></head>
<body><h1>今日要闻</h1>
<ul>
${items}
</ul>
<p>标注了来源的条目为已核实内容。</p>
</body></html>`;
}

export interface HeadlinesRequest {
  path: string;
  atMs: number;
  day: number;
}

export interface HeadlinesServer {
  url: string;
  setDay: (day: number) => void;
  day: () => number;
  requests: () => readonly HeadlinesRequest[];
  close: () => Promise<void>;
}

/** Serves `/headlines` for the current virtual day and logs each request with the virtual time it arrived. */
export async function startHeadlinesServer(
  now: () => number = () => Date.now(),
): Promise<HeadlinesServer> {
  let day = 1;
  const log: HeadlinesRequest[] = [];
  const server: Server = createServer((incoming, outgoing) => {
    const path = new URL(incoming.url ?? '/', 'http://127.0.0.1').pathname;
    if (path !== '/headlines') {
      outgoing.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      outgoing.end('Not found');
      return;
    }
    log.push({ path, atMs: now(), day });
    outgoing.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    });
    outgoing.end(pageHtml(day));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('headlines fixture server did not bind a port');
  return {
    url: `http://127.0.0.1:${address.port}/headlines`,
    setDay: (next) => {
      headlinesOfDay(next);
      day = next;
    },
    day: () => day,
    requests: () => log,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
