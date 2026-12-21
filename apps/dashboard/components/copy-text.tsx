"use client";
import { Copy } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";

export function CopyText({ label, text }: { label: string; text: string }) {
	const [status, setStatus] = useState("");
	async function copy() {
		try {
			await navigator.clipboard.writeText(text);
			setStatus("Copied.");
		} catch {
			setStatus(
				label === "prompt"
					? "Clipboard unavailable. Open Preview prompt and select the text to copy it."
					: "Clipboard unavailable. Select the text to copy it.",
			);
		}
	}
	return (
		<div className="flex flex-wrap items-center gap-3">
			<Button type="button" size="sm" onClick={copy}>
				<Copy aria-hidden="true" />
				Copy {label}
			</Button>
			<span role="status" className="text-muted-foreground">
				{status}
			</span>
		</div>
	);
}
