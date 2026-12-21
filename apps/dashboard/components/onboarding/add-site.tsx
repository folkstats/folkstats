"use client";

import { Plus } from "lucide-react";
import { useRouter } from "next/navigation";
import { Dialog } from "radix-ui";
import { type FormEvent, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { createSiteApi, PermissionError } from "@/lib/api/server";
import { siteDefaults } from "./domain";

export function AddSite({ csrfToken }: { csrfToken: string }) {
	const [visible, setVisible] = useState(false);
	const [busy, setBusy] = useState(false);
	return (
		<Dialog.Root
			open={visible}
			onOpenChange={(next) => {
				if (!busy) setVisible(next);
			}}
		>
			<Dialog.Trigger asChild>
				<Button type="button">
					<Plus aria-hidden="true" />
					Add site
				</Button>
			</Dialog.Trigger>
			<Dialog.Portal>
				<Dialog.Overlay className="fixed inset-0 z-50 bg-black/40" />
				<Dialog.Content className="fixed top-1/2 left-1/2 z-50 max-h-[92dvh] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border bg-card p-5 text-card-foreground shadow-lg sm:p-6">
					<Dialog.Title className="mb-5 text-xl font-semibold">
						Add site
					</Dialog.Title>
					<Dialog.Description className="sr-only">
						You’ll get tracking instructions after creating the site.
					</Dialog.Description>
					<SiteForm csrfToken={csrfToken} busy={busy} setBusy={setBusy} />
				</Dialog.Content>
			</Dialog.Portal>
		</Dialog.Root>
	);
}

const errors = {
	slug: "That slug is in use. Choose a different slug.",
	domain:
		"Another site already uses this domain. Check Sites, including archived sites.",
	zone: "The server doesn’t recognize this time zone. Choose another one.",
	invalid: "Check the domain, site name and slug, then try again.",
};

function SiteForm({
	csrfToken,
	busy,
	setBusy,
}: {
	csrfToken: string;
	busy: boolean;
	setBusy: (busy: boolean) => void;
}) {
	const router = useRouter();
	const identifiers = useRef<HTMLDetailsElement>(null);
	function editIdentifiers(message: string) {
		if (identifiers.current) identifiers.current.open = true;
		setMessage(message);
	}
	const [domain, setDomain] = useState("");
	const [name, setName] = useState<string>();
	const [slug, setSlug] = useState<string>();
	const [message, setMessage] = useState("");
	const defaults = siteDefaults(domain);
	const [zone] = useState(
		() => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
	);
	const [zones] = useState(() =>
		Array.from(
			new Set(["UTC", zone, ...Intl.supportedValuesOf("timeZone")]),
			(value) => (
				<option key={value} value={value}>
					{value}
				</option>
			),
		),
	);

	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		const fields = new FormData(event.currentTarget);
		const consent = fields.get("consent");
		const analytics_mode = fields.get("mode");
		if (!defaults)
			return setMessage("Enter one domain without a protocol, port or path.");
		const input = {
			name: (name ?? defaults.name).trim(),
			slug: slug ?? defaults.slug,
		};
		if (!input.name) return editIdentifiers("Enter a site name.");
		if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(input.slug))
			return editIdentifiers(
				"Use lowercase letters, numbers and single dashes for the slug.",
			);
		if (analytics_mode !== "privacy" && analytics_mode !== "extended")
			return setMessage("Choose an analytics mode.");
		if (consent !== "wait" && consent !== "immediate")
			return setMessage("Choose when to count visits.");
		setMessage("");
		setBusy(true);
		try {
			const result = await createSiteApi(csrfToken, {
				...input,
				hostname: defaults.hostname,
				time_zone: String(fields.get("zone")),
				analytics_mode,
				require_consent: consent === "wait",
				respect_gpc: fields.has("gpc"),
			});
			if (result === "created") {
				router.push(`/setup/${encodeURIComponent(input.slug)}`);
				// Update the shared layout's site list after the owner POST.
				router.refresh();
				return;
			}
			if (result === "slug") editIdentifiers(errors[result]);
			else setMessage(errors[result]);
		} catch (error) {
			setMessage(
				error instanceof PermissionError
					? "Reload the page and sign in again."
					: "Couldn’t confirm creation. Check Sites before trying again.",
			);
		}
		setBusy(false);
	}

	return (
		<form onSubmit={submit} noValidate aria-busy={busy}>
			<fieldset disabled={busy} className="space-y-4 text-sm">
				<div className="grid gap-3 font-medium sm:grid-cols-2">
					<label htmlFor="create-site-domain" className="grid min-w-0 gap-1.5">
						Domain
						<Input
							id="create-site-domain"
							required
							value={domain}
							onChange={(event) => setDomain(event.target.value)}
							placeholder="example.com"
							maxLength={400}
							autoCapitalize="none"
							spellCheck={false}
						/>
					</label>
					<label className="grid min-w-0 gap-1.5">
						Time zone
						<select
							name="zone"
							defaultValue={zone}
							className="h-9 w-full rounded-md border border-input bg-card px-2 font-normal shadow-xs"
						>
							{zones}
						</select>
					</label>
				</div>
				<details ref={identifiers}>
					<summary className="cursor-pointer text-muted-foreground">
						Name and slug
					</summary>
					<div className="mt-3 grid gap-3 font-medium sm:grid-cols-2">
						<label htmlFor="create-site-name" className="grid min-w-0 gap-1.5">
							Site name
							<Input
								id="create-site-name"
								required
								maxLength={100}
								value={name ?? defaults?.name ?? ""}
								onChange={(event) => setName(event.target.value)}
							/>
						</label>
						<label htmlFor="create-site-slug" className="grid min-w-0 gap-1.5">
							Slug
							<Input
								id="create-site-slug"
								required
								maxLength={63}
								autoCapitalize="none"
								spellCheck={false}
								value={slug ?? defaults?.slug ?? ""}
								onChange={(event) => setSlug(event.target.value)}
							/>
						</label>
					</div>
				</details>
				<fieldset className="space-y-2">
					<legend className="mb-2 font-medium">
						Analytics mode{" "}
						<span className="font-normal text-muted-foreground">
							· Permanent
						</span>
					</legend>
					<label className="flex items-start gap-2">
						<input
							type="radio"
							name="mode"
							value="privacy"
							defaultChecked
							className="mt-1 accent-primary"
							aria-label="Privacy"
							aria-describedby="about-privacy"
						/>
						<span>
							Privacy{" "}
							<span id="about-privacy" className="block text-muted-foreground">
								Group visits and show totals.
							</span>
						</span>
					</label>
					<label className="flex items-start gap-2">
						<input
							type="radio"
							name="mode"
							value="extended"
							className="mt-1 accent-primary"
							aria-label="Extended"
							aria-describedby="about-extended"
						/>
						<span>
							Extended{" "}
							<span id="about-extended" className="block text-muted-foreground">
								Add individual journeys, account links and payment attribution.
							</span>
						</span>
					</label>
					<p className="text-muted-foreground">
						Both start without cookies and keep events and inactive sessions for
						24 calendar months.
					</p>
				</fieldset>
				<fieldset className="flex flex-wrap gap-x-5 gap-y-2">
					<legend className="mb-2 font-medium">When to count visits</legend>
					<label className="flex items-center gap-2">
						<input
							type="radio"
							name="consent"
							value="wait"
							required
							className="accent-primary"
						/>
						Wait for consent
					</label>
					<label className="flex items-center gap-2">
						<input
							type="radio"
							name="consent"
							value="immediate"
							required
							className="accent-primary"
						/>
						Count immediately
					</label>
				</fieldset>
				<label className="flex items-center gap-2">
					<input
						type="checkbox"
						name="gpc"
						defaultChecked
						className="accent-primary"
					/>
					Respect Global Privacy Control
				</label>
				{message && (
					<p role="alert" className="text-destructive">
						{message}
					</p>
				)}
				<div className="flex justify-end gap-2">
					<Dialog.Close asChild>
						<Button type="button" variant="outline">
							Cancel
						</Button>
					</Dialog.Close>
					<Button type="submit" disabled={busy}>
						Create site
					</Button>
				</div>
			</fieldset>
		</form>
	);
}
