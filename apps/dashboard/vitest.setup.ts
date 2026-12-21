import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

// Only a test that runs in a DOM has a document.
if (typeof document !== "undefined") {
	afterEach(() => cleanup());
	// jsdom has no layout, and Radix asks for a ResizeObserver. A test of a
	// Recharts chart removes this stub, because Recharts keeps the size it
	// was given when there is no ResizeObserver, and measures a zero when
	// there is one that never reports.
	globalThis.ResizeObserver = class {
		observe() {}
		unobserve() {}
		disconnect() {}
	};
}
