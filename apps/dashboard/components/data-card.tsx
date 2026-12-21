import { TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { Help } from "@/components/help";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/**
 * What a card can be besides its content. Loading, empty and error never show
 * the children, so they can never look like a healthy zero.
 */
export type CardState =
	| { kind: "ready" }
	| { kind: "loading" }
	| { kind: "empty"; message?: string }
	| { kind: "error"; message?: string };

export function DataCard({
	name,
	title,
	description,
	help,
	state,
	children,
	className,
}: {
	/** Names the card for a flow that has to find it. Not shown. */
	name?: string;
	title: string;
	description?: string;
	help?: ReactNode;
	state: CardState;
	children?: ReactNode;
	className?: string;
}) {
	const heading = (
		<CardTitle
			role="heading"
			aria-level={2}
			className="text-sm font-medium text-muted-foreground"
		>
			{title}
		</CardTitle>
	);
	return (
		<Card
			id={name === "pages" || name === "sources" ? name : undefined}
			data-card={name}
			data-state={state.kind}
			className={cn(
				"min-w-0",
				state.kind === "empty" && "border-dashed",
				className,
			)}
		>
			<CardHeader>
				{help ? (
					<div className="flex items-center gap-1">
						{heading}
						<Help label={title}>{help}</Help>
					</div>
				) : (
					heading
				)}
				{description ? <CardDescription>{description}</CardDescription> : null}
			</CardHeader>
			<CardContent aria-busy={state.kind === "loading" ? true : undefined}>
				<Body state={state}>{children}</Body>
			</CardContent>
		</Card>
	);
}

function Body({ state, children }: { state: CardState; children?: ReactNode }) {
	switch (state.kind) {
		case "ready":
			return children;
		case "loading":
			return (
				<div className="space-y-3">
					<span className="sr-only">Loading</span>
					<Skeleton className="h-8 w-24" />
					<Skeleton className="h-4 w-40" />
				</div>
			);
		case "empty":
			return (
				<p className="text-sm text-muted-foreground">
					{state.message ?? "No data yet."}
				</p>
			);
		case "error":
			return (
				<p
					role="alert"
					className="flex items-center gap-2 text-sm text-destructive"
				>
					<TriangleAlert aria-hidden="true" className="size-4 shrink-0" />
					{state.message ?? "This number is not available."}
				</p>
			);
	}
}
