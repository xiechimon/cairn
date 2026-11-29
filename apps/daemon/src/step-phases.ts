export interface StepPhases {
  markPrepareEnd(): void;
  markOpenStart(): void;
  markOpenEnd(): void;
  setPromptChars(chars: number): void;
  markEvent(): void;
  markThinking(): void;
  markText(): void;
  flush(): void;
}

export interface StepPhaseOptions {
  stepId: string;
  modelKey: string;
  startedAt: number;
  now?: () => number;
  log: (line: string) => void;
}

const EMPTY = '-';

export const noopStepPhases: StepPhases = {
  markPrepareEnd: () => {},
  markOpenStart: () => {},
  markOpenEnd: () => {},
  setPromptChars: () => {},
  markEvent: () => {},
  markThinking: () => {},
  markText: () => {},
  flush: () => {},
};

function since(start: number | undefined, at: number | undefined): string {
  return at === undefined || start === undefined
    ? EMPTY
    : String(Math.max(0, Math.round(at - start)));
}

export function createStepPhases(options: StepPhaseOptions): StepPhases {
  const now = options.now ?? Date.now;
  let prepareEnd: number | undefined;
  let openStart: number | undefined;
  let openEnd: number | undefined;
  let promptChars = 0;
  let firstEvent: number | undefined;
  let firstThinking: number | undefined;
  let firstText: number | undefined;
  let reported = false;

  const report = (): void => {
    if (reported || (firstText === undefined && firstEvent === undefined)) return;
    reported = true;
    options.log(
      [
        `phase step=${options.stepId}`,
        `model=${options.modelKey}`,
        `startedAt=${options.startedAt}`,
        `prepareMs=${since(options.startedAt, prepareEnd)}`,
        `openMs=${since(openStart, openEnd)}`,
        `promptChars=${promptChars}`,
        `firstEventMs=${since(options.startedAt, firstEvent)}`,
        `firstThinkingMs=${since(options.startedAt, firstThinking)}`,
        `firstTextMs=${since(options.startedAt, firstText)}`,
      ].join(' '),
    );
  };

  return {
    markPrepareEnd: () => {
      prepareEnd ??= now();
    },
    markOpenStart: () => {
      openStart ??= now();
    },
    markOpenEnd: () => {
      openEnd ??= now();
    },
    setPromptChars: (chars) => {
      promptChars = Math.max(0, Math.trunc(chars));
    },
    markEvent: () => {
      firstEvent ??= now();
    },
    markThinking: () => {
      firstThinking ??= now();
    },
    markText: () => {
      firstText ??= now();
      report();
    },
    flush: report,
  };
}
