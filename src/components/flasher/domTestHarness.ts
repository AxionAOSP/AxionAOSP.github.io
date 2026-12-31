// SPDX-License-Identifier: Apache-2.0
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

type TestEventListener = (event: TestEvent) => void;
type TestListenerOptions = boolean | { capture?: boolean };

export interface TestEventInit {
  shiftKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
}

export interface DomHarness {
  window: TestNode;
  document: TestDocument;
  appRoot: TestHtmlElement;
  root: Root;
  cleanup: () => void;
}

export const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
const WINDOW_NODE = 0;
const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const DOCUMENT_NODE = 9;
const MISSING_GLOBAL = Symbol("missing-global");
const ATTR_SELECTOR =
  /^\[([a-zA-Z_][a-zA-Z0-9_:-]*)(?:=(?:"([^"]*)"|'([^']*)'|([^\s\x22\x27\x5b\x5d()=,]+)))?\]/;

type NodePredicate = (element: TestNode) => boolean;

function eventListenerKey(type: string, options?: TestListenerOptions): string {
  const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
  return `${capture ? "c" : "b"}:${type}`;
}

function skipSelectorSpaces(source: string, start: number): number {
  let index = start;
  while (index < source.length && /\s/.test(source[index])) {
    index += 1;
  }
  return index;
}

function parseAttributeCheck(source: string, start: number): [NodePredicate, number] {
  const match = ATTR_SELECTOR.exec(source.slice(start));
  if (!match) {
    throw new Error(`Unsupported selector: ${source}`);
  }
  const name = match[1];
  const expected = match[2] ?? match[3] ?? match[4];
  const predicate: NodePredicate =
    expected === undefined
      ? (element) => element.hasAttribute(name)
      : (element) => element.getAttribute(name) === expected;
  return [predicate, start + match[0].length];
}

function parseCompoundSelector(
  source: string, start: number, allowNot: boolean
): [NodePredicate, number] {
  const checks: NodePredicate[] = [];
  let index = start;
  const tagMatch = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(source.slice(index));
  if (tagMatch) {
    const expected = tagMatch[0].toLowerCase();
    checks.push((element) => element.tagName.toLowerCase() === expected);
    index += tagMatch[0].length;
  }
  while (index < source.length) {
    const ch = source[index];
    if (ch === "," || ch === ")" || /\s/.test(ch)) {
      break;
    }
    if (ch === "[") {
      const [predicate, nextIndex] = parseAttributeCheck(source, index);
      checks.push(predicate);
      index = nextIndex;
    } else if (ch === "#" || ch === ".") {
      const targetMatch = /^[a-zA-Z0-9_-]+/.exec(source.slice(index + 1));
      if (!targetMatch) {
        throw new Error(`Unsupported selector: ${source}`);
      }
      const target = targetMatch[0];
      checks.push(
        ch === "#"
          ? (element) => element.getAttribute("id") === target
          : (element) =>
              (element.getAttribute("class") ?? "").split(/\s+/).filter(Boolean).includes(target)
      );
      index += 1 + target.length;
    } else if (ch === ":" && allowNot && source.startsWith(":not(", index)) {
      const innerStart = skipSelectorSpaces(source, index + 5);
      const [negated, innerEnd] = parseCompoundSelector(source, innerStart, false);
      const closeIndex = skipSelectorSpaces(source, innerEnd);
      if (source[closeIndex] !== ")") {
        throw new Error(`Unsupported selector: ${source}`);
      }
      index = closeIndex + 1;
      checks.push((element) => !negated(element));
    } else {
      throw new Error(`Unsupported selector: ${source}`);
    }
  }
  if (checks.length === 0) {
    throw new Error(`Unsupported selector: ${source}`);
  }
  return [(element) => checks.every((check) => check(element)), index];
}

function compileSelector(selector: string): NodePredicate {
  const matchers: NodePredicate[] = [];
  let index = 0;
  while (true) {
    const start = skipSelectorSpaces(selector, index);
    const [matcher, afterCompound] = parseCompoundSelector(selector, start, true);
    matchers.push(matcher);
    index = skipSelectorSpaces(selector, afterCompound);
    if (index === selector.length) {
      return (element) => matchers.some((matches) => matches(element));
    }
    if (selector[index] !== ",") {
      throw new Error(`Unsupported selector: ${selector}`);
    }
    index += 1;
  }
}

export class TestEvent {
  readonly bubbles = true;
  defaultPrevented = false;
  target: TestNode | null = null;
  currentTarget: TestNode | null = null;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
  constructor(readonly type: string, readonly key = "", init?: TestEventInit) {
    this.shiftKey = Boolean(init?.shiftKey);
    this.ctrlKey = Boolean(init?.ctrlKey);
    this.altKey = Boolean(init?.altKey);
    this.metaKey = Boolean(init?.metaKey);
  }
  preventDefault(): void {
    this.defaultPrevented = true;
  }
}

function collectAncestors(node: TestNode): TestNode[] {
  const chain: TestNode[] = [];
  for (let current: TestNode | null = node; current !== null; current = current.parentNode) {
    chain.push(current);
  }
  return chain;
}

export class TestNode {
  private readonly listeners = new Map<string, Set<TestEventListener>>();
  private readonly attributes = new Map<string, string>();
  readonly childNodes: TestNode[] = [];
  readonly style: Record<string, string> = {};
  parentNode: TestNode | null = null;
  constructor(
    readonly nodeType: number, readonly tagName: string,
    readonly ownerDocument: TestDocument | null,
    public nodeValue: string | null = null, readonly namespaceURI = HTML_NAMESPACE
  ) {}
  get nodeName(): string {
    return this.tagName;
  }
  get firstChild(): TestNode | null {
    return this.childNodes[0] ?? null;
  }
  get children(): TestNode[] {
    return this.childNodes.filter((node) => node.nodeType === ELEMENT_NODE);
  }
  get isConnected(): boolean {
    return this.ancestors().some((node) => node.nodeType === DOCUMENT_NODE);
  }
  get textContent(): string {
    return this.nodeType === TEXT_NODE
      ? (this.nodeValue ?? "")
      : this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(value: string) {
    if (this.nodeType === TEXT_NODE) {
      this.nodeValue = value;
      return;
    }
    while (this.childNodes.length > 0) {
      this.removeChild(this.childNodes[0]);
    }
    if (value && this.ownerDocument) {
      this.appendChild(this.ownerDocument.createTextNode(value));
    }
  }
  addEventListener(type: string, fn: TestEventListener, options?: TestListenerOptions): void {
    const key = eventListenerKey(type, options);
    this.listeners.set(key, (this.listeners.get(key) ?? new Set<TestEventListener>()).add(fn));
  }
  removeEventListener(type: string, fn: TestEventListener, options?: TestListenerOptions): void {
    this.listeners.get(eventListenerKey(type, options))?.delete(fn);
  }
  ancestors(): TestNode[] {
    return collectAncestors(this);
  }
  private dispatchPhase(event: TestEvent, targets: TestNode[], capture: boolean): void {
    const key = eventListenerKey(event.type, capture);
    for (const target of targets) {
      event.currentTarget = target;
      for (const handler of [...(target.listeners.get(key) ?? [])]) {
        handler.call(target, event);
      }
    }
  }
  dispatchEvent(event: TestEvent): boolean {
    event.target = this;
    const path = this.ancestors();
    try {
      this.dispatchPhase(event, [...path].reverse(), true);
      this.dispatchPhase(event, path, false);
    } finally {
      event.currentTarget = null;
    }
    return !event.defaultPrevented;
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name.toLowerCase(), String(value));
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name.toLowerCase());
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name.toLowerCase());
  }
  appendChild<T extends TestNode>(child: T): T {
    return this.insertBefore(child, null);
  }
  insertBefore<T extends TestNode>(child: T, ref: TestNode | null): T {
    if (child === ref && child.parentNode === this) {
      return child;
    }
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    const index = ref ? this.childNodes.indexOf(ref) : -1;
    this.childNodes.splice(index >= 0 ? index : this.childNodes.length, 0, child);
    return child;
  }
  removeChild<T extends TestNode>(child: T): T {
    const index = this.childNodes.indexOf(child);
    if (index >= 0) {
      this.ownerDocument?.blurIfContained(child);
      this.childNodes.splice(index, 1);
      child.parentNode = null;
    }
    return child;
  }
  private collectMatches(predicate: NodePredicate, results: TestNode[]): TestNode[] {
    for (const child of this.children) {
      if (predicate(child)) {
        results.push(child);
      }
      child.collectMatches(predicate, results);
    }
    return results;
  }
  querySelectorAll(selector: string): TestNode[] {
    return this.collectMatches(compileSelector(selector), []);
  }
  querySelector(selector: string): TestNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

export class TestHtmlElement extends TestNode {
  constructor(tag: string, ownerDocument: TestDocument) {
    super(ELEMENT_NODE, tag.toUpperCase(), ownerDocument);
  }
  private setBooleanAttribute(name: string, value: boolean): void {
    if (value) {
      this.setAttribute(name, "");
    } else {
      this.removeAttribute(name);
    }
  }
  override setAttribute(name: string, value: string): void {
    super.setAttribute(name, value);
    const normalized = name.toLowerCase();
    if (normalized === "disabled" || normalized === "inert") {
      this.ownerDocument?.blurIfContained(this);
    }
  }
  get disabled(): boolean {
    return this.hasAttribute("disabled");
  }
  set disabled(value: boolean) {
    this.setBooleanAttribute("disabled", value);
  }
  get inert(): boolean {
    return this.hasAttribute("inert");
  }
  set inert(value: boolean) {
    this.setBooleanAttribute("inert", value);
  }
  private isInteractionBlocked(): boolean {
    return this.ancestors().some(
      (node) => node instanceof TestHtmlElement && (node.inert || node.disabled)
    );
  }
  focus(): void {
    if (!this.ownerDocument || !this.isConnected || this.isInteractionBlocked()) {
      return;
    }
    this.ownerDocument.activeElement = this;
  }
  click(): void {
    if (this.isInteractionBlocked()) {
      return;
    }
    act(() => {
      this.dispatchEvent(new TestEvent("click"));
    });
  }
}

class TestOptionElement extends TestHtmlElement {
  private isSelected = false;
  constructor(ownerDocument: TestDocument) {
    super("option", ownerDocument);
  }
  get selected(): boolean {
    return this.isSelected;
  }
  set selected(value: boolean) {
    this.isSelected = Boolean(value);
    const select = this.isSelected
      ? this.ancestors().find((node) => node instanceof TestSelectElement) : null;
    if (select instanceof TestSelectElement && !select.multiple) {
      for (const option of select.options) {
        if (option !== this) {
          option.isSelected = false;
        }
      }
    }
  }
  get value(): string {
    return this.getAttribute("value") ?? this.textContent;
  }
  set value(val: string) {
    this.setAttribute("value", String(val));
  }
}

export class TestSelectElement extends TestHtmlElement {
  multiple = false;
  constructor(ownerDocument: TestDocument) {
    super("select", ownerDocument);
  }
  get options(): TestOptionElement[] {
    return this.querySelectorAll("option").filter(
      (node): node is TestOptionElement => node instanceof TestOptionElement
    );
  }
  get value(): string {
    return this.options.find((opt) => opt.selected)?.value ?? "";
  }
  set value(val: string) {
    const next = String(val);
    for (const option of this.options) {
      option.selected = option.value === next;
    }
  }
}

export class TestDocument extends TestNode {
  readonly documentElement = new TestHtmlElement("html", this);
  readonly body = new TestHtmlElement("body", this);
  readonly defaultView = Object.assign(new TestNode(WINDOW_NODE, "#window", null), {
    document: this,
    HTMLIFrameElement: class extends TestHtmlElement {},
  });
  activeElement: TestNode | null = this.body;
  constructor() {
    super(DOCUMENT_NODE, "#document", null);
    this.parentNode = this.defaultView;
    this.appendChild(this.documentElement).appendChild(this.body);
  }
  blurIfContained(node: TestNode): void {
    if (this.activeElement?.ancestors().includes(node)) {
      this.activeElement = this.body;
    }
  }
  createElement(tag: string): TestHtmlElement {
    const lower = tag.toLowerCase();
    if (lower === "select") {
      return new TestSelectElement(this);
    }
    if (lower === "option") {
      return new TestOptionElement(this);
    }
    return new TestHtmlElement(tag, this);
  }
  createElementNS(ns: string, tag: string): TestNode {
    return ns === SVG_NAMESPACE
      ? new TestNode(ELEMENT_NODE, tag, this, null, ns)
      : this.createElement(tag);
  }
  createTextNode(data: string): TestNode {
    return new TestNode(TEXT_NODE, "#text", this, data);
  }
}

let activeDom: DomHarness | null = null;

export function cleanupActiveTestDom(): void {
  const current = activeDom;
  activeDom = null;
  current?.cleanup();
}

function patchGlobals(patch: Record<string, unknown>): () => void {
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = Object.keys(patch).map(
    (key) => [key, Object.hasOwn(globals, key) ? globals[key] : MISSING_GLOBAL] as const
  );
  Object.assign(globals, patch);
  return () => {
    for (const [key, value] of saved) {
      if (value === MISSING_GLOBAL) {
        delete globals[key];
      } else {
        globals[key] = value;
      }
    }
  };
}

export function installTestDom(): DomHarness {
  cleanupActiveTestDom();
  const document = new TestDocument();
  const appRoot = document.body.appendChild(document.createElement("div"));
  const restore = patchGlobals({
    window: document.defaultView,
    document,
    HTMLElement: TestHtmlElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  try {
    const root = createRoot(appRoot as unknown as Element);
    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;
      if (activeDom?.cleanup === cleanup) {
        activeDom = null;
      }
      try {
        act(() => {
          root.unmount();
        });
      } finally {
        restore();
      }
    };
    activeDom = {
      window: document.defaultView,
      document,
      appRoot,
      root,
      cleanup,
    };
    return activeDom;
  } catch (error) {
    restore();
    throw error;
  }
}

export function asHtmlElement(node: TestNode | null, label: string): TestHtmlElement {
  if (!(node instanceof TestHtmlElement)) {
    throw new Error(`Expected ${label} to be HTMLElement`);
  }
  return node;
}

export function renderInAct(root: Root, element: ReactNode): void {
  act(() => {
    root.render(element);
  });
}

export function pressKey(target: TestNode, key: string, init?: TestEventInit): TestEvent {
  const event = new TestEvent("keydown", key, init);
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}
