import { PatchDiff } from '@pierre/diffs/react';
import { FileTree } from '@pierre/trees';
import * as esbuild from 'esbuild-wasm/esm/browser.js';
import { init as initGhostty, Terminal } from 'ghostty-web';
import { createRoot } from 'react-dom/client';

window.probeErrors = [];
window.addEventListener('error', (event) =>
  window.probeErrors.push(String(event.message || event.error)),
);
window.addEventListener('unhandledrejection', (event) =>
  window.probeErrors.push(String(event.reason?.message || event.reason)),
);

function makeFilePatch(fileIndex) {
  const lines = [];
  lines.push(`diff --git a/src/file-${fileIndex}.ts b/src/file-${fileIndex}.ts`);
  lines.push('index 1111111..2222222 100644');
  lines.push(`--- a/src/file-${fileIndex}.ts`);
  lines.push(`+++ b/src/file-${fileIndex}.ts`);
  lines.push('@@ -1,8 +1,9 @@');
  lines.push(' const a = 1');
  lines.push(' const b = 2');
  lines.push('-const c = 3');
  lines.push('+const c = 30');
  lines.push(' const d = 4');
  lines.push(' const e = 5');
  lines.push(' const f = 6');
  lines.push(' const g = 7');
  lines.push(' const h = 8');
  lines.push('+const added = true');
  return lines.join('\n');
}

function DiffProbe() {
  return (
    <div>
      {Array.from({ length: 50 }, (_, index) => (
        <PatchDiff
          key={index}
          patch={makeFilePatch(index)}
          disableWorkerPool
          options={{ diffStyle: 'unified', theme: 'github-dark' }}
          style={{ height: 180, overflow: 'auto', display: 'block', marginBottom: 12 }}
        />
      ))}
    </div>
  );
}

async function setupTerminal() {
  await initGhostty();
  const terminalData = [];
  const term = new Terminal({ fontSize: 14, cols: 80, rows: 12 });
  term.open(document.getElementById('terminal'));
  term.onData((data) => terminalData.push(data));
  term.write('$ ready\r\n');
  window.terminalProbe = {
    data: terminalData,
    focus: () => term.focus(),
    write: (text) => term.write(text),
    dispose: () => term.dispose(),
  };
  return { opened: true };
}

async function setupDiffAndTree() {
  const started = performance.now();
  const patchBytes = Array.from({ length: 50 }, (_, index) => makeFilePatch(index).length).reduce(
    (a, b) => a + b,
    0,
  );
  const root = createRoot(document.getElementById('diff'));
  root.render(<DiffProbe />);
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const diffMs = performance.now() - started;
  const treeStarted = performance.now();
  const paths = [];
  for (let dir = 0; dir < 10; dir += 1)
    for (let file = 0; file < 30; file += 1) paths.push(`src/module-${dir}/file-${file}.tsx`);
  const tree = new FileTree({
    paths,
    initialExpansion: 'open',
    search: true,
    flattenEmptyDirectories: true,
  });
  tree.render({ containerWrapper: document.getElementById('tree') });
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const treeMs = performance.now() - treeStarted;
  const treeHost = document.getElementById('tree');
  const treeShadowNodes =
    treeHost.firstElementChild?.shadowRoot?.querySelectorAll('*').length ??
    treeHost.shadowRoot?.querySelectorAll('*').length ??
    0;
  return {
    diffMs,
    treeMs,
    patchBytes,
    diffDomNodes: document.getElementById('diff').querySelectorAll('*').length,
    treeDomNodes: treeShadowNodes,
    treeHostChildren: treeHost.children.length,
  };
}

async function setupTsxSandbox() {
  await esbuild.initialize({ wasmURL: '/esbuild.wasm', worker: false });
  const source = `const el=document.createElement('button'); el.textContent='probe'; document.body.appendChild(el);`;
  const transformed = await esbuild.transform(source, {
    loader: 'tsx',
    jsx: 'transform',
    target: 'es2022',
  });
  const iframe = document.createElement('iframe');
  iframe.setAttribute('sandbox', 'allow-scripts allow-forms allow-downloads');
  iframe.style.cssText = 'width:320px;height:100px;border:1px solid #999';
  document.getElementById('sandbox').appendChild(iframe);
  const resultPromise = new Promise((resolve) => {
    const listener = (event) => {
      if (event.source === iframe.contentWindow) {
        window.removeEventListener('message', listener);
        resolve(event.data);
      }
    };
    window.addEventListener('message', listener);
    setTimeout(() => resolve({ timeout: true }), 3000);
  });
  const script = `${transformed.code}\nconst result={compiled:true};\ntry{result.parentAccess=!!parent.document && parent.document !== document;}catch(e){result.parentAccess=false;result.parentBlocked=true}\ntry{result.cookie=document.cookie;result.cookieAccess=true}catch(e){result.cookieAccess=false;result.cookieBlocked=true}\ntry{localStorage.setItem('x','1');result.storageAccess=true}catch(e){result.storageAccess=false;result.storageBlocked=true}\nparent.postMessage(result,'*');`;
  iframe.srcdoc = `<!doctype html><html><body><script>${script.replaceAll('</script', '<\\/script')}</script></body></html>`;
  const result = await resultPromise;
  return { ...result, outputBytes: transformed.code.length };
}

window.setupProbe = async () => {
  const terminal = await setupTerminal();
  const render = await setupDiffAndTree();
  const sandbox = await setupTsxSandbox();
  window.probeReady = { terminal, render, sandbox };
  return window.probeReady;
};
