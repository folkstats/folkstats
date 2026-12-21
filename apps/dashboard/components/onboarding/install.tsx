"use client";

import { useEffect, useState } from "react";
import { CopyText } from "@/components/copy-text";
import { DataCard } from "@/components/data-card";
import { Button } from "@/components/ui/button";
import { setupGuide } from "@/edition/guide";
import type { SetupSite } from "@/lib/onboarding";
import { INSTALL, instructions } from "./instructions";

function Example({ text }: { text: string }) {
	return (
		<pre className="mt-2 max-h-64 overflow-auto rounded-xl bg-muted/60 p-4 text-sm leading-6 whitespace-pre-wrap [overflow-wrap:anywhere]">
			{text}
		</pre>
	);
}

function McpDirections({
	origin,
	configuration,
}: {
	origin: string;
	configuration: string;
}) {
	return (
		<>
			<h3 className="font-medium">Finish setup</h3>
			<p>
				Connect your agent, then paste the prompt. Supply{" "}
				<code>METRICS_API_KEY</code> through your agent host’s secret store. Use
				a read-only key for this site. Keep it out of chat and configuration
				files.
			</p>
			<details className="space-y-3">
				<summary className="cursor-pointer text-muted-foreground">
					MCP configuration
				</summary>
				<p>
					Confirm {origin} and the site ID. If your client supports{" "}
					<code>mcpServers</code>, replace the example path with the absolute
					path to the script in a trusted, built Folkstats checkout. Start it
					locally over stdio.
				</p>
				<Example text={configuration} />
				<CopyText label="configuration" text={configuration} />
				{!setupGuide.readOnly && (
					<p>
						To add the first goal to an empty plan or create a seven-day funnel,
						restart with <code>METRICS_MCP_SETUP=true</code> and a key with read
						and manage access for this site alone.
					</p>
				)}
			</details>
			<p>
				Check that your client’s confirmation matches the preview before
				approving any change.
			</p>
		</>
	);
}

const methods = ["Agent", "MCP", "Manual", "CLI"] as const;
type Method = (typeof methods)[number];

function Directions({
	method,
	origin,
	wait,
}: {
	method: Exclude<Method, "MCP">;
	origin: string;
	wait: boolean | null;
}) {
	switch (method) {
		case "Agent":
			return (
				<p>
					Paste this prompt into your coding agent. Keep private keys out of
					chat.
				</p>
			);
		case "Manual":
			return (
				<>
					<p>{setupGuide.tag(origin)}</p>
					{wait && (
						<p>
							After the script loads, restore the saved choice. Call{" "}
							<code>window.folkstats.consent(true)</code> only on grant and{" "}
							<code>window.folkstats.consent(false)</code> on refusal or
							withdrawal.
						</p>
					)}
				</>
			);
		case "CLI":
			return (
				<>
					<p>
						The CLI is unpublished. Export <code>FOLKSTATS_CLI</code> to the
						absolute path of <code>packages/cli/dist/main.js</code> in a trusted
						built checkout.
					</p>
					<p>
						Confirm {origin} and export it as <code>METRICS_URL</code> together
						with <code>METRICS_API_KEY</code> in a private environment. Use a
						read-only key for this site. Stop if either is missing.
					</p>
					<p>{setupGuide.cli}</p>
				</>
			);
	}
}

function Choices({ site, origin }: { site: SetupSite; origin: string }) {
	const [method, setMethod] = useState<Method>(
		setupGuide.readOnly ? "Manual" : "Agent",
	);
	const [task, setTask] = useState(INSTALL);
	const guide = instructions(site, origin);
	const tasks = Object.keys(guide.prompts);
	if (!tasks.length && "problem" in guide)
		return <p role="alert">{guide.problem}</p>;
	if (!tasks.includes(INSTALL)) tasks.unshift(INSTALL);
	const label = {
		Agent: "prompt",
		MCP: "prompt",
		Manual: "snippet",
		CLI: "commands",
	}[method];
	const mcp = "mcp" in guide ? guide.mcp : undefined;
	const selected = {
		Agent: guide.prompts[task],
		MCP: mcp?.prompt,
		Manual: "snippet" in guide ? guide.snippet : undefined,
		CLI: guide.commands,
	}[method];
	return (
		<div className="space-y-4 text-sm leading-relaxed [overflow-wrap:anywhere]">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div className="flex flex-wrap rounded-lg bg-muted p-1">
					{methods
						.filter((name) => !setupGuide.readOnly || name !== "Agent")
						.map((name) => (
							<Button
								key={name}
								type="button"
								size="sm"
								className="px-2 sm:px-3"
								variant={method === name ? "outline" : "ghost"}
								aria-pressed={name === method}
								onClick={() => setMethod(name)}
							>
								{name}
							</Button>
						))}
				</div>
				{method === "Agent" && (
					<select
						aria-label="Agent task"
						className="h-9 max-w-full rounded-lg border bg-background px-3"
						value={task}
						onChange={(event) => setTask(event.target.value)}
					>
						{tasks.map((name) => (
							<option key={name}>{name}</option>
						))}
					</select>
				)}
			</div>
			{!selected && "problem" in guide && <p role="alert">{guide.problem}</p>}
			{selected && (
				<>
					{method === "MCP" ? (
						mcp && (
							<McpDirections
								origin={origin}
								configuration={mcp.configuration}
							/>
						)
					) : (
						<Directions
							method={method}
							origin={origin}
							wait={site.settings.require_consent}
						/>
					)}
					<details key={selected} open={label !== "prompt"}>
						<summary className="cursor-pointer text-muted-foreground">
							Preview {label}
						</summary>
						<Example text={selected} />
					</details>
					<CopyText key={method + selected} label={label} text={selected} />
				</>
			)}
		</div>
	);
}

export function Install({ site }: { site: SetupSite }) {
	const [origin, setOrigin] = useState("");
	useEffect(() => setOrigin(window.location.origin), []);
	return (
		<DataCard
			name="install"
			title="Site setup"
			state={origin ? { kind: "ready" } : { kind: "loading" }}
		>
			{origin && <Choices site={site} origin={origin} />}
		</DataCard>
	);
}
