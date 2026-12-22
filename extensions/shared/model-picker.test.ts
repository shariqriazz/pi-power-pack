import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { buildModelPickerItems, ModelPickerComponent, type ModelPickerItem } from "./model-picker.ts";

const dummyTheme = {
  fg: (_name: string, text: string) => text,
  bg: (_name: string, text: string) => text,
  bold: (text: string) => text,
};

function harness(items: ModelPickerItem[], currentModel?: string, terminal = { rows: 24, columns: 80 }) {
  let finished: string | undefined | null = null;
  let renderRequests = 0;

  const tui = {
    terminal,
    requestRender: () => {
      renderRequests++;
    },
  };

  const keys = {
    matches: () => false,
  };

  const component = new ModelPickerComponent(
    tui as never,
    dummyTheme as never,
    keys as never,
    { title: "Select Model", currentModel },
    items,
    (res) => {
      finished = res;
    },
  );

  return { component, getResult: () => finished, getRenderRequests: () => renderRequests };
}

test("model picker renders bounded frame and filters items dynamically", () => {
  const sampleItems: ModelPickerItem[] = [
    { provider: "google", id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", contextWindow: 1_000_000, reasoning: true },
    {
      provider: "anthropic",
      id: "claude-3-5-sonnet",
      name: "Claude 3.5 Sonnet",
      contextWindow: 200_000,
      reasoning: true,
    },
    { provider: "openai", id: "gpt-4o", name: "GPT-4o", contextWindow: 128_000 },
  ];

  const h = harness(sampleItems, "google/gemini-2.5-flash");
  const lines = h.component.render(80);
  assert.ok(lines.length >= 18);
  assert.match(lines.join("\n"), /Gemini 2.5 Flash/);
  assert.match(lines.join("\n"), /1M ctx/);

  // Type search query "gpt"
  h.component.handleInput("g");
  h.component.handleInput("p");
  h.component.handleInput("t");

  const filteredLines = h.component.render(80);
  assert.match(filteredLines.join("\n"), /GPT-4o/);

  // Select item with enter
  h.component.handleInput("\r");
  assert.equal(h.getResult(), "openai/gpt-4o");
});

test("model picker cancels with escape", () => {
  const sampleItems: ModelPickerItem[] = [{ provider: "google", id: "gemini-2.5-flash" }];
  const h = harness(sampleItems);
  h.component.handleInput("\x1b");
  assert.equal(h.getResult(), undefined);
});

test("buildModelPickerItems prioritizes active/configured models from getAvailable", () => {
  const ctx = {
    modelRegistry: {
      getAvailable() {
        return [{ provider: "google", id: "gemini-2.5-flash", name: "Gemini 2.5 Flash" }];
      },
      getAll() {
        return [
          { provider: "google", id: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
          { provider: "unconfigured-provider", id: "some-model", name: "Some Model" },
        ];
      },
    },
  };
  const items = buildModelPickerItems(ctx as never);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, "gemini-2.5-flash");
  assert.equal(items[0].provider, "google");
});

test("buildModelPickerItems never falls back to unconfigured models", () => {
  const ctx = {
    modelRegistry: {
      getAvailable() {
        return [];
      },
      getAll() {
        return [{ provider: "unconfigured-provider", id: "some-model", name: "Some Model" }];
      },
    },
  };
  const items = buildModelPickerItems(ctx as never, { extraChoices: [{ id: "inherit", label: "inherit" }] });
  assert.deepEqual(
    items.map((item) => item.id),
    ["inherit"],
  );
});

test("model picker keeps the selected item visible when scrolled mid-list", () => {
  const many: ModelPickerItem[] = Array.from({ length: 40 }, (_, index) => ({
    provider: "p",
    id: `model-${String(index).padStart(2, "0")}`,
    isCurrent: index === 20,
  }));
  const h = harness(many, "p/model-20");
  const output = h.component.render(80).join("\n");
  assert.match(output, /model-20/);
  assert.match(output, /↑ \d+ more/);
  assert.match(output, /↓ \d+ more/);
});

test("model picker scroll-boundary sweep preserves height, width, and selected-row visibility", () => {
  const width = 72;
  for (const rows of [12, 18, 24, 40]) {
    for (const total of [0, 1, 2, 5, 6, 7, 12, 20, 40]) {
      const items: ModelPickerItem[] = Array.from({ length: total }, (_, index) => ({
        provider: "prov",
        id: `m-${String(index).padStart(2, "0")}`,
        contextWindow: 200_000,
        reasoning: index % 2 === 0,
      }));
      if (total === 0) {
        const h = harness(items, undefined, { rows, columns: width });
        const lines = h.component.render(width);
        assert.ok(lines.length <= rows, `rows=${rows} total=0 produced ${lines.length} lines`);
        for (const line of lines) {
          assert.ok(visibleWidth(line) <= width, `line exceeded width=${width}: ${visibleWidth(line)}`);
        }
        continue;
      }
      for (let selected = 0; selected < total; selected++) {
        const withCurrent = items.map((item, idx) => ({ ...item, isCurrent: idx === selected }));
        const h = harness(withCurrent, `prov/m-${String(selected).padStart(2, "0")}`, { rows, columns: width });
        const lines = h.component.render(width);
        assert.ok(lines.length <= rows, `rows=${rows} total=${total} selected=${selected}: ${lines.length} > ${rows}`);
        for (const line of lines) {
          assert.ok(visibleWidth(line) <= width, `line exceeded width=${width}: ${visibleWidth(line)}`);
        }
        const expectedId = `m-${String(selected).padStart(2, "0")}`;
        assert.ok(
          lines.some((line) => line.includes("❯") && line.includes(expectedId)),
          `rows=${rows} total=${total} selected=${selected} missing selected row ${expectedId}`,
        );
      }
    }
  }
});
