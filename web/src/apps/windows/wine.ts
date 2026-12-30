import type { TerminalApp } from "../types.ts";
import { WINE_DOWNLOADS, WINE_FILES, WINE_PACKAGES } from "../wine.ts";
export default {
	id: "wine", title: "Wine", desc: "Wine",
	needs: { net: true, wayland: true, wine: true },
	packages: { debian: WINE_PACKAGES }, downloads: WINE_DOWNLOADS, files: { ...WINE_FILES },
	commands: ["./wine.sh wine notepad"],
} satisfies TerminalApp;
