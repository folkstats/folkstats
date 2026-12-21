// Clears what a run that was killed left behind. It starts no stack.
import { removeStack } from "./stack.mjs";

export default function globalSetup() {
	removeStack();
}
