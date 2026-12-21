"use client";

import { ArrowDown, ArrowUp, ListFilter, Plus, Trash2, X } from "lucide-react";
import { useRef } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { type DraftFilter, type DraftStep, newStep } from "@/lib/funnel-draft";

export const choice =
	"h-9 w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-ring";

function PropertyFilter({
	filter,
	privacy,
	page,
	position,
	change,
	remove,
}: {
	filter: DraftFilter;
	privacy: boolean;
	page: boolean;
	position: string;
	change: (value: Partial<DraftFilter>) => void;
	remove: () => void;
}) {
	const property = `Property ${position}`;
	const label = `Value ${position}`;
	const options =
		privacy && filter.key === "link_type"
			? ["primary", "secondary"]
			: filter.type === "boolean"
				? ["true", "false"]
				: null;
	return (
		<div className="flex items-center gap-1">
			<div className="grid min-w-0 flex-1 grid-cols-2 items-center gap-2 sm:flex">
				{privacy ? (
					<select
						aria-label={property}
						className={choice}
						value={filter.key}
						onChange={(e) =>
							change({
								key: e.target.value,
								value: e.target.value === "link_type" ? "primary" : "",
							})
						}
					>
						<option>page_id</option>
						{!page && (
							<>
								<option>link_id</option>
								<option>link_type</option>
							</>
						)}
					</select>
				) : (
					<>
						<Input
							placeholder="Property"
							aria-label={property}
							value={filter.key}
							maxLength={64}
							onChange={(e) => change({ key: e.target.value })}
						/>
						<select
							className={`${choice} sm:max-w-28`}
							aria-label={`Type ${position}`}
							value={filter.type}
							onChange={(e) =>
								change({
									type: e.target.value as DraftFilter["type"],
									value: e.target.value === "boolean" ? "true" : "",
								})
							}
						>
							<option value="string">Text</option>
							<option value="number">Number</option>
							<option value="boolean">Boolean</option>
						</select>
					</>
				)}
				<span className="hidden text-muted-foreground sm:block">=</span>
				{options ? (
					<select
						className={choice + (privacy ? "" : " col-span-2")}
						aria-label={label}
						value={filter.value}
						onChange={(e) => change({ value: e.target.value })}
					>
						{options.map((value) => (
							<option key={value}>{value}</option>
						))}
					</select>
				) : (
					<Input
						className={privacy ? "" : "col-span-2"}
						aria-label={label}
						value={filter.value}
						maxLength={500}
						type={filter.type === "number" ? "number" : "text"}
						step="any"
						placeholder={
							privacy
								? filter.key === "page_id"
									? "p_docs"
									: "l_next"
								: "Value"
						}
						onChange={(e) => change({ value: e.target.value })}
					/>
				)}
			</div>
			<Button
				type="button"
				size="icon-sm"
				variant="ghost"
				aria-label={`Remove filter ${position}`}
				onClick={remove}
			>
				<X aria-hidden="true" />
			</Button>
		</div>
	);
}

export function FunnelSteps({
	steps,
	privacy,
	onChange,
}: {
	steps: DraftStep[];
	privacy: boolean;
	onChange: (steps: DraftStep[]) => void;
}) {
	// Stable keys keep focus with the edited step through a reorder.
	const nextId = useRef(30);
	function move(index: number, offset: number) {
		const item = steps[index];
		if (!item) return;
		onChange(steps.toSpliced(index, 1).toSpliced(index + offset, 0, item));
	}
	return (
		<div className="grid gap-3">
			<div>
				<h3 className="font-semibold">Steps in order</h3>
				<p className="text-sm text-muted-foreground">
					Use 2 to 8 steps. Other activity can happen in between.
				</p>
			</div>
			{steps.map((step, i) => {
				const n = i + 1;
				const page = step.kind === "path";
				function update(patch: Partial<DraftStep>) {
					onChange(steps.with(i, { ...step, ...patch }));
				}
				function addFilter() {
					const key = privacy
						? (["page_id", "link_id", "link_type"].find(
								(key) => !step.filters.some((f) => f.key === key),
							) ?? "page_id")
						: "";
					update({
						filters: [
							...step.filters,
							{
								id: nextId.current++,
								key,
								type: "string",
								value: key === "link_type" ? "primary" : "",
							},
						],
					});
				}
				return (
					<div
						key={step.id}
						className="min-w-0 space-y-3 rounded-xl border bg-card p-3 sm:p-4"
					>
						<div className="flex items-center gap-1">
							<span className="mr-auto text-sm font-medium">Step {n}</span>
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								aria-label={`Move step ${n} up`}
								disabled={i === 0}
								onClick={() => move(i, -1)}
							>
								<ArrowUp aria-hidden="true" />
							</Button>
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								aria-label={`Move step ${n} down`}
								disabled={n === steps.length}
								onClick={() => move(i, 1)}
							>
								<ArrowDown aria-hidden="true" />
							</Button>
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								aria-label={`Remove step ${n}`}
								disabled={steps.length <= 2}
								onClick={() => onChange(steps.toSpliced(i, 1))}
							>
								<Trash2 aria-hidden="true" />
							</Button>
						</div>
						<div className="flex min-w-0 gap-2">
							<select
								className={`${choice} max-w-24 sm:max-w-32`}
								aria-label={`Step type ${n}`}
								value={step.kind}
								onChange={(e) =>
									update({
										kind: e.target.value === "event" ? "event" : "path",
										value: "",
										filters:
											privacy && e.target.value === "path"
												? step.filters.filter(
														(filter) => filter.key === "page_id",
													)
												: step.filters,
									})
								}
							>
								<option value="path">Page</option>
								<option value="event">Event</option>
							</select>
							<Input
								aria-label={(page ? "Page path " : "Event name ") + n}
								value={step.value}
								maxLength={page ? 200 : 120}
								required
								placeholder={page ? "/pricing" : "signup_completed"}
								onChange={(e) => update({ value: e.target.value })}
							/>
						</div>
						{step.filters.length > 0 && (
							<p className="text-xs text-muted-foreground">
								Match all properties exactly
							</p>
						)}
						{step.filters.map((filter, j) => (
							<PropertyFilter
								key={filter.id}
								filter={filter}
								page={page}
								privacy={privacy}
								position={`${n}.${j + 1}`}
								change={(patch) =>
									update({
										filters: step.filters.with(j, { ...filter, ...patch }),
									})
								}
								remove={() => update({ filters: step.filters.toSpliced(j, 1) })}
							/>
						))}
						<Button
							type="button"
							variant="ghost"
							size="xs"
							className="text-muted-foreground"
							aria-label={`Add filter to step ${n}`}
							disabled={step.filters.length >= (privacy ? (page ? 1 : 3) : 30)}
							onClick={addFilter}
						>
							<ListFilter aria-hidden="true" />
							Add filter
						</Button>
					</div>
				);
			})}
			<Button
				type="button"
				variant="outline"
				className="justify-self-start"
				disabled={steps.length >= 8}
				onClick={() => onChange([...steps, newStep(nextId.current++)])}
			>
				<Plus aria-hidden="true" />
				Add step
			</Button>
		</div>
	);
}
