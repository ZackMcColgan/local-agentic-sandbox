import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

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

test("Flat menu spec - nav rows are icon rows without boxes or tiles", () => {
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
  assert.ok(helper.includes("rounded-full"), "Active nav row is a pill (rounded-full)");
  assert.ok(helper.includes("bg-emerald-500/15"), "Active nav row uses the emerald pill");
});

test("Flat menu spec - More group holds Skills and Morning report", () => {
  assert.ok(drawerSrc.includes('data-testid="drawer-more-toggle"'), "More row exists");
  assert.ok(drawerSrc.includes('onNavigate("skills")'), "Skills navigates from the More group");
  assert.ok(
    drawerSrc.includes('onNavigate("morning-report")'),
    "Morning report navigates from the More group"
  );
});

test("Flat menu spec - Recents offers All plus status filters and search across all sessions", () => {
  assert.match(
    drawerSrc,
    /const STATUS_FILTERS[\s\S]*?id: "all"[\s\S]*?id: "running"[\s\S]*?id: "completed"[\s\S]*?id: "blocked"[\s\S]*?\n\];/,
    "Recents offers All plus running/completed/blocked filters"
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

test("Flat menu spec - outline pin toggle per row", () => {
  assert.match(
    drawerSrc,
    /data-testid=\{`thread-pin-toggle-\$\{thread\.id\}`\}/,
    "Each row has a pin toggle"
  );
  assert.ok(drawerSrc.includes("aria-pressed={isPinned}"), "Pin toggle exposes pressed state");
  assert.ok(drawerSrc.includes("const togglePin = (threadId: string)"), "Pin state is per-thread");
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
});

test("Flat menu spec - OLED true black with emerald accent", () => {
  assert.ok(drawerSrc.includes("dark:bg-black"), "Drawer surface is true black");
  assert.ok(drawerSrc.includes("dark:border-white/[0.08]"), "Flat hairline divider");
  assert.ok(!drawerSrc.includes("dark:bg-[#0e0e12]"), "No lifted panel greys");
  assert.ok(!drawerSrc.includes("dark:bg-zinc-950"), "No lifted panel greys");
});
