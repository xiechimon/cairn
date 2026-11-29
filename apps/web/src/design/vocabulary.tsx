import { cn } from 'cn';
import { type ReactNode, useState } from 'react';
import vocabularyJson from '../../../../docs/design/vocabulary.json?raw';
import { NeedsYouCount } from '../board/phone-tabs.js';
import { MessageBubble } from '../components/chat/message-bubble.js';
import { CODE_PILL_CLS } from '../components/code-pill.js';
import { ToggleSwitch } from '../components/toggle-switch.js';
import { Button } from '../components/ui/button.js';
import { Checkbox } from '../components/ui/checkbox.js';
import { citationLabel, truncateMiddle } from '../lib/truncate-middle.js';
import { Cell, Section, Specimen } from './specimen.js';

export interface VocabularyTerm {
  id: string;
  term: string;
  category: string;
  definition: string;
  status: 'covered' | 'na';
  rules: string[];
  say?: string;
  reason?: string;
  spec?: string;
  demo?: string;
  source: string;
}

export const VOCABULARY: VocabularyTerm[] = JSON.parse(vocabularyJson).terms;

const SAMPLE_URL = 'https://docs.example.com/guides/agents/remote-runners';
const SAMPLE_FILE = 'quarterly-research-report-final-draft-v7.pdf';
const CHAT_SAMPLE =
  'I fixed the three failing tests; next I run the full suite and merge once nothing else regresses.';

function Pair({ before, after }: { before: ReactNode; after: ReactNode }) {
  return (
    <>
      <Cell label="Before">{before}</Cell>
      <Cell label="Cairn">{after}</Cell>
    </>
  );
}

function Hit({ children }: { children: ReactNode }) {
  return <span className="outline-1 outline-(--focus-ring) outline-dashed">{children}</span>;
}

function DemoMenu({ outer, inner }: { outer: string; inner: string }) {
  return (
    <div className={cn('w-42 bg-popover p-1.5 shadow-(--e2)', outer)}>
      {['Rename', 'Project settings', 'Archive'].map((label, i) => (
        <div
          key={label}
          className={cn(
            'flex h-6.75 items-center px-2.5 text-meta',
            inner,
            i === 0 && 'bg-(--sidebar-active)',
          )}
        >
          {label}
        </div>
      ))}
    </div>
  );
}

function Toggles() {
  const [now, setNow] = useState(true);
  const [later, setLater] = useState(false);
  return (
    <>
      <Cell label="Applies at once">
        <ToggleSwitch checked={now} onCheckedChange={setNow} aria-label="Notifications" />
        <span className="text-ui">Notifications</span>
      </Cell>
      <Cell label="Committed by Save">
        <Checkbox checked={later} onCheckedChange={setLater} aria-label="Import skill" />
        <span className="text-ui">Import skill</span>
        <Button size="sm" variant="outline">
          Save
        </Button>
      </Cell>
    </>
  );
}

export const VOCAB_DEMOS: Record<string, () => ReactNode> = {
  'font-weight': () => (
    <Pair
      before={
        <span className="text-ui">
          Tests <span className="font-bold">passed</span>
        </span>
      }
      after={
        <span className="text-ui">
          Tests <strong>passed</strong>
        </span>
      }
    />
  ),
  'tabular-numbers': () => (
    <Pair
      before={
        <span className="flex flex-col text-ui proportional-nums">
          <span>11:11</span>
          <span>08:48</span>
        </span>
      }
      after={
        <span className="flex flex-col text-ui">
          <span>11:11</span>
          <span>08:48</span>
        </span>
      }
    />
  ),
  'inline-code': () => (
    <Pair
      before={
        <span className="text-ui">
          Run{' '}
          <code className="rounded-(--cds-radius-sm) bg-(--muted) px-1 py-px text-meta">
            pnpm test
          </code>
        </span>
      }
      after={
        <span className="text-ui">
          Run <code className={CODE_PILL_CLS}>pnpm test</code>
        </span>
      }
    />
  ),
  'line-height': () => (
    <Pair
      before={
        <MessageBubble side="coordinator" className="max-w-72 leading-5">
          {CHAT_SAMPLE}
        </MessageBubble>
      }
      after={
        <MessageBubble side="coordinator" className="max-w-72">
          {CHAT_SAMPLE}
        </MessageBubble>
      }
    />
  ),
  'badge-counter': () => (
    <Pair
      before={
        <span className="grid h-4.5 min-w-4.5 place-items-center rounded-full bg-(--count-badge) px-1 text-caption leading-none font-semibold text-(--count-badge-ink)">
          128
        </span>
      }
      after={
        <span className="relative inline-block size-6">
          <NeedsYouCount count={128} className="top-0 left-0" />
        </span>
      }
    />
  ),
  'touch-target': () => (
    <Pair
      before={
        <Hit>
          <span className="text-ui text-(--chat-link)">Open</span>
        </Hit>
      }
      after={
        <span className="relative text-ui text-(--chat-link)">
          Open
          <span className="absolute -inset-x-1 -inset-y-1 outline-1 outline-(--focus-ring) outline-dashed" />
        </span>
      }
    />
  ),
  'middle-truncation': () => (
    <Pair
      before={<span className="block w-48 truncate text-ui">{SAMPLE_FILE}</span>}
      after={
        <span className="block w-48 text-ui" title={SAMPLE_FILE}>
          {truncateMiddle(SAMPLE_FILE, 24)}
        </span>
      }
    />
  ),
  'citation-pill': () => (
    <Pair
      before={<span className="text-ui break-all text-(--chat-link)">{SAMPLE_URL}</span>}
      after={
        <a href={SAMPLE_URL} title={SAMPLE_URL} className="text-ui text-(--chat-link) no-underline">
          {citationLabel(SAMPLE_URL)}
        </a>
      }
    />
  ),
  'border-radius': () => (
    <Pair
      before={<DemoMenu outer="rounded-(--radius-tile)" inner="rounded-(--cds-radius-md)" />}
      after={<DemoMenu outer="rounded-(--radius-popover)" inner="rounded-(--radius-menu-item)" />}
    />
  ),
  'concentric-radius': () => (
    <Pair
      before={
        <DemoMenu outer="rounded-(--radius-menu-item)" inner="rounded-(--radius-menu-item)" />
      }
      after={<DemoMenu outer="rounded-(--radius-popover)" inner="rounded-(--radius-menu-item)" />}
    />
  ),
  gap: () => (
    <Pair
      before={
        <span className="flex items-center gap-2.5 text-ui">
          <span className="size-4 rounded-full bg-muted" />
          Label
        </span>
      }
      after={
        <span className="flex items-center gap-2 text-ui">
          <span className="size-4 rounded-full bg-muted" />
          Label
        </span>
      }
    />
  ),
  'line-clamp': () => (
    <Pair
      before={<span className="block w-56 text-ui">{CHAT_SAMPLE.repeat(2)}</span>}
      after={<span className="block w-56 line-clamp-2 text-ui">{CHAT_SAMPLE.repeat(2)}</span>}
    />
  ),
  'switch-vs-checkbox': () => <Toggles />,
};

function TermRow({ term }: { term: VocabularyTerm }) {
  return (
    <div id={`term-${term.id}`} className="flex scroll-mt-4 flex-col gap-1 py-3">
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="text-ui font-medium text-foreground">{term.term}</span>
        {term.rules.map((id) => (
          <code key={id} className={CODE_PILL_CLS}>
            {id}
          </code>
        ))}
        {term.status === 'na' && <span className="text-meta text-content-tertiary">n.a.</span>}
      </div>
      <span className="text-meta text-content-secondary">{term.definition}</span>
      <span className="text-meta text-content-tertiary">
        {term.status === 'na' ? term.reason : term.say}
      </span>
    </div>
  );
}

export function VocabularySection() {
  const categories = [...new Set(VOCABULARY.map((term) => term.category))];
  return (
    <Section
      id="vocabulary"
      title="Vocabulary"
      lede="Ninety design terms, each tied to the rule that holds it. Look one up with node scripts/design-rules-for.mjs <term>."
    >
      {VOCABULARY.filter((term) => term.demo === term.id).map((term) => (
        <Specimen
          key={term.id}
          id={`vocab-${term.id}`}
          title={term.term}
          note={term.rules.join(' ')}
        >
          {VOCAB_DEMOS[term.id]?.()}
        </Specimen>
      ))}
      {categories.map((category) => (
        <Specimen key={category} id={`vocab-list-${category}`} title={category}>
          <div className="-my-3 w-full divide-y divide-border">
            {VOCABULARY.filter((term) => term.category === category).map((term) => (
              <TermRow key={term.id} term={term} />
            ))}
          </div>
        </Specimen>
      ))}
    </Section>
  );
}
