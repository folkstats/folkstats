/**
 * The kinds of actor (#249). Every stored event and session has one, and
 * a backend can mark a linked session or server event as `agent` (#250).
 * `crawler` is #213 and `bot` #113. Unknown stays a person. The order is the order of
 * precedence of the actors list, so evidence of a person wins.
 *
 * This is the one list. The server reads it, the checks of migration 0036
 * repeat it and a test holds them equal, and the command line's own list is
 * held equal to the committed OpenAPI document by its test.
 */
export const ACTOR_KINDS = ["person", "agent", "bot", "crawler"] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];
