import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  buildVirtualLayout,
  computeVirtualWindow,
  type VirtualItem,
} from "../lib/threads/virtualList";

const WEB_UI_ROOT = path.resolve(__dirname, "..");
const drawerSrc = fs.readFileSync(
  path.join(WEB_UI_ROOT, "components", "NavigationDrawer.tsx"),
  "utf8"
);

const navBlock = (): string => {
  const match = drawerSrc.match(/<nav[\s\S]*?<\/nav>/);
  assert.ok(match, "Expected nav element");
  return match[0];
};

const navRowClassHelper = (): string => {
  const match = drawerSrc.match(/const navRowClass = [\s\S]*?\n\n/);
  assert.ok(match, "navRowClass helper present");
  return match[0];
};

test("Flat menu spec - header carries title, search icon and close", () => {
  const header = drawerSrc.match(/Header: title \+ search \+ close[\s\S]*?\{searchOpen && \(/);
  assert.ok(header, "Expected header block with title/search/close");
  const block = header[0];
  assert.ok(
    drawerSrc.includes(">Agent</span>") || />\s*Agent\s*<\/span>/.test(drawerSrc),
    "Header keeps the Agent title"
  );
  assert.match(block, /text-zinc-100/, "Header title uses the primary text tier");
  assert.ok(
    block.includes('data-testid="drawer-search-toggle"'),
    "Header has a search icon toggle"
  );
  assert.ok(block.includes('aria-label="Close drawer"'), "Header keeps the close control");
  assert.ok(!/rounded-(2xl|3xl)\s*bg-/.test(block), "Header must not render boxed tiles");
});

test("Flat menu spec - nav rows are flat 40px icon rows without boxes or tiles", () => {
  const block = navBlock();
  for (const destination of ["Sessions", "Board", "Builds", "Projects", "Files", "More"]) {
    assert.ok(
      block.includes(">" + destination + "<"),
      "Nav must include destination " + destination
    );
  }
  assert.ok(
    !block.includes("rounded-2xl"),
    "Nav rows are flat: no rounded-2xl tiles in the nav block"
  );
  const helper = navRowClassHelper();
  assert.ok(helper.includes("h-[40px] min-h-[40px]"), "Nav rows are flat 40px height");
  assert.ok(helper.includes("rounded-full"), "Active nav row is a pill (rounded-full)");
  assert.ok(helper.includes("bg-emerald-500/15"), "Active nav row uses the emerald pill");
});

test("Flat menu spec - More group holds Skills, Morning report, and Settings", () => {
  assert.ok(drawerSrc.includes('data-testid="drawer-more-toggle"'), "More row exists");
  assert.ok(drawerSrc.includes('onNavigate("skills")'), "Skills navigates from the More group");
  assert.ok(
    drawerSrc.includes('onNavigate("morning-report")'),
    "Morning report navigates from the More group"
  );
  assert.ok(
    drawerSrc.includes('data-testid="drawer-more-settings-item"'),
    "Settings is also accessible inside the More group"
  );
});

test("Flat menu spec - Recents offers All, Running, and Pinned filters with search", () => {
  assert.match(
    drawerSrc,
    /const STATUS_FILTERS[\s\S]*?id: "all"[\s\S]*?id: "running"[\s\S]*?id: "pinned"[\s\S]*?\n\];/,
    "Recents offers All/Running/Pinned filters"
  );
  assert.match(
    drawerSrc,
    /data-testid=\{`drawer-filter-\$\{filter\.id\}`\}/,
    "Filter chips carry a testid"
  );
  assert.ok(drawerSrc.includes('data-testid="drawer-search-input"'), "Recents search input exists");
  assert.ok(
    drawerSrc.includes("Search all sessions"),
    "Search label states it covers all sessions"
  );
  assert.ok(
    drawerSrc.includes("const visibleThreads = useMemo"),
    "Search and filters derive the visible list"
  );
});

test("Flat menu spec - status dots: running amber, completed green, blocked red", () => {
  const fn = drawerSrc.match(/function statusDotClass[\s\S]*?\n\}/);
  assert.ok(fn, "statusDotClass helper exists");
  assert.ok(fn[0].includes("bg-rose-500"), "blocked and failed render red");
  assert.ok(fn[0].includes("bg-amber-500"), "running renders amber");
  assert.ok(fn[0].includes("bg-emerald-500"), "completed renders emerald");
});

test("Flat menu spec - outline pin toggle per row with persistence", () => {
  assert.match(
    drawerSrc,
    /data-testid=\{`thread-pin-toggle-\$\{thread\.id\}`\}/,
    "Each row has a pin toggle"
  );
  assert.ok(drawerSrc.includes("aria-pressed={isPinned}"), "Pin toggle exposes pressed state");
  assert.ok(drawerSrc.includes("const togglePin = (threadId: string)"), "Pin state is per-thread");
  assert.ok(drawerSrc.includes("PINNED_STORAGE_KEY"), "Pinned IDs persist in localStorage");
});

test("Flat menu spec - full-width mobile overlay with no chat sliver and 48px virtualized rows", () => {
  assert.ok(
    drawerSrc.includes('className="relative w-full sm:w-[400px]'),
    "Drawer covers 100% width on mobile with no chat sliver"
  );
  assert.ok(drawerSrc.includes("THREAD_ROW_HEIGHT = 48"), "Thread rows are dense 48px");
  assert.ok(drawerSrc.includes('data-virtualized="true"'), "Recents scroller is virtualized");
  assert.ok(drawerSrc.includes("computeVirtualWindow"), "Uses virtual window computation");
});

test("Flat menu spec - virtualList slices 594 threads accurately at top, middle, and bottom", () => {
  const items: VirtualItem<{ id: string }>[] = [];
  for (let d = 0; d < 6; d++) {
    items.push({ kind: "header", key: `h-${d}`, label: `Day ${d}`, height: 28 });
    for (let i = 0; i < 99; i++) {
      items.push({
        kind: "thread",
        key: `t-${d}-${i}`,
        item: { id: `t-${d}-${i}` },
        height: 48,
      });
    }
  }
  assert.equal(items.filter((x) => x.kind === "thread").length, 594);

  const layout = buildVirtualLayout(items);
  assert.equal(layout.totalHeight, 6 * 28 + 594 * 48);

  const top = computeVirtualWindow(layout, 0, 500, 6);
  assert.equal(top.startIndex, 0);
  assert.equal(top.offsetY, 0);
  assert.ok(top.endIndex - top.startIndex < 25, "Top window mounts small subset of 594 threads");

  const mid = computeVirtualWindow(layout, layout.totalHeight / 2, 500, 6);
  assert.ok(mid.startIndex > 200, "Middle window starts past item 200");
  assert.ok(mid.endIndex - mid.startIndex < 30, "Middle window stays compact");
  assert.equal(mid.offsetY, layout.offsets[mid.startIndex]);

  const bottom = computeVirtualWindow(layout, layout.totalHeight - 500, 500, 6);
  assert.equal(bottom.endIndex, layout.items.length);
  assert.ok(bottom.endIndex - bottom.startIndex < 25, "Bottom window stays compact");
});

test("Flat menu spec - bottom bar: gear circle, emerald New pill, icon-only temporary chat", () => {
  const bottom = drawerSrc.match(/Bottom: settings gear circle[\s\S]*/);
  assert.ok(bottom, "Expected bottom block");
  const block = bottom[0];
  assert.ok(block.includes("rounded-full"), "Bottom controls are circular pills");
  assert.ok(block.includes("<Settings"), "Settings renders as a circular gear button");
  assert.ok(block.includes("bg-emerald-500"), "New action uses the emerald accent");
  assert.ok(block.includes("<span>New</span>"), "New is a compact pill labelled New");
  assert.ok(block.includes('data-testid="new-temp-thread-btn"'), "Temporary chat button exists");
  assert.ok(block.includes("<EyeOff"), "Temporary chat is an eye-off icon");
  assert.ok(
    !block.includes("Temporary chat</span>"),
    "Temporary must be icon only, never a big labelled button"
  );
  // Single compact footer row keeps Recents >= 60% height on 390x844
  assert.ok(
    !block.includes("flex justify-end pb-3"),
    "EyeOff temp button shares the single footer row"
  );
});

test("Flat menu spec - OLED true black with emerald accent", () => {
  assert.ok(drawerSrc.includes("dark:bg-black"), "Drawer surface is true black");
  assert.ok(drawerSrc.includes("dark:border-white/[0.08]"), "Flat hairline divider");
  assert.ok(!drawerSrc.includes("dark:bg-[#0e0e12]"), "No lifted panel greys");
  assert.ok(!drawerSrc.includes("dark:bg-zinc-950"), "No lifted panel greys");
});
