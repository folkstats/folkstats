/** Keep the same key and contents across every attempt at one message. */
export interface EmailMessage {
	to: string;
	subject: string;
	text: string;
	/** Only trusted, rendered HTML from the report generator. */
	html?: string;
	idempotencyKey: string;
}

/** Remaining counts. Negative signals measure bounces and complaints, not sends. */
export interface EmailBudget {
	hourly: number;
	daily: number;
	monthly: number;
	negativeSignals: number;
}

/** No outcome proves delivery. A duplicate tells us only that the key was used. */
export type SendResult =
	| "queued"
	| "scheduled"
	| "pending_approval"
	| "blocked"
	| "duplicate"
	| "rejected"
	| "unavailable";

export interface EmailSender {
	send(message: EmailMessage): Promise<SendResult>;
	/** null means the available budget is unknown. */
	budget(): Promise<EmailBudget | null>;
}
