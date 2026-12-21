// Runs once at the end of every run, whether the flows passed or not. It
// removes the stack and its image, and says where the screenshots are.
import { existsSync } from "node:fs";
import { screensDir } from "./screens.mjs";
import { removeStack } from "./stack.mjs";

export default function globalTeardown() {
	removeStack();
	if (existsSync(screensDir)) {
		console.log("Screenshots are in test-results/screens/");
	}
}
