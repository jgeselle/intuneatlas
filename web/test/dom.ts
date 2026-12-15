import { JSDOM } from "jsdom";
import { act, type ReactElement } from "react";

/**
 * A browser for the tests that click and type: jsdom's window and
 * document, made global before React's DOM renderer is loaded. Import
 * this module first. What jsdom doesn't have and the app asks for
 * (matchMedia, scrollIntoView, an observer of sizes) is stood in for —
 * nothing here lays anything out.
 */
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "http://localhost:7878/", pretendToBeVisual: true });
const { window } = dom;

for (const name of Object.getOwnPropertyNames(window)) {
  if (name in globalThis) continue;
  Object.defineProperty(globalThis, name, { configurable: true, get: () => window[name as keyof typeof window] });
}
Object.defineProperty(globalThis, "window", { configurable: true, value: window });
Object.defineProperty(globalThis, "document", { configurable: true, value: window.document });
Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as unknown as typeof window.matchMedia;
window.HTMLElement.prototype.scrollIntoView = () => {};
window.scrollTo = () => {};
class NoResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.assign(window, { ResizeObserver: NoResizeObserver });
Object.assign(globalThis, { ResizeObserver: NoResizeObserver });

const { createRoot } = await import("react-dom/client");

/** Puts the address bar where a test wants it, before the app reads it. */
export function visit(pathAndSearch: string): void {
  dom.reconfigure({ url: "http://localhost:7878" + pathAndSearch });
}

/** Renders into a fresh container; `unmount` takes it away again. */
export async function mount(element: ReactElement): Promise<{ container: HTMLElement; unmount: () => Promise<void> }> {
  const container = window.document.createElement("div");
  window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(element));
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

/** Lets promises the page is waiting on (a fetch, a state update after it) run to their end. */
export async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

export async function click(element: Element): Promise<void> {
  await act(async () => {
    // The app's own dropdown picks on mousedown, so a click here is the whole press.
    element.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    element.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true, cancelable: true }));
    element.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

/** Types over what a field holds, the way React hears it. */
export async function type(field: Element, text: string): Promise<void> {
  const prototype = field instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

const textOf = (element: Element) => (element.textContent ?? "").replace(/\s+/g, " ").trim();

/** The one button with this text or accessible name inside `within`. */
export function button(within: Element, name: string): HTMLButtonElement {
  const found = buttons(within, name);
  if (found.length !== 1) throw new Error(`Expected one "${name}" button, found ${found.length}`);
  return found[0];
}

export function buttons(within: Element, name: string): HTMLButtonElement[] {
  return [...within.querySelectorAll("button")].filter((b) => textOf(b) === name || b.getAttribute("aria-label") === name);
}

/** Picks an option from one of the app's own dropdowns, named by its aria-label. */
export async function choose(within: Element, dropdown: string, option: string): Promise<void> {
  const opener = within.querySelector(`[role="combobox"][aria-label="${dropdown}"]`);
  if (!opener) throw new Error(`No "${dropdown}" dropdown`);
  await click(opener);
  const item = [...opener.parentElement!.querySelectorAll('[role="option"]')].find((o) => textOf(o) === option);
  if (!item) throw new Error(`"${dropdown}" has no option "${option}"`);
  await click(item);
}

/** The smallest list item or section holding this text — a policy card, a baseline card. */
export function card(within: Element, text: string): HTMLElement {
  const items = [...within.querySelectorAll<HTMLElement>("li")].filter((li) => textOf(li).includes(text));
  const innermost = items.filter((li) => !items.some((other) => other !== li && li.contains(other)));
  if (innermost.length !== 1) throw new Error(`Expected one card with "${text}", found ${innermost.length}`);
  return innermost[0];
}

/** Ends the browser, and with it the timers that would keep the test process running. Call once, after the last test. */
export function closeBrowser(): void {
  window.close();
}

export { textOf };
