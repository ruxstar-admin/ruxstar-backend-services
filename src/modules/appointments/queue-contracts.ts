import { Type, type Static, type TSchema } from "typebox";
import { Envelope, ListEnvelope, ObjectIdString, Strict } from "../../contracts/common.js";

const Nullable = <T extends TSchema>(schema: T, options?: { description: string }) => Type.Union([schema, Type.Null()], options);
const Count = Type.Integer({ minimum: 0 });
const TokenStatus = Type.Union(
  [Type.Literal("waiting"), Type.Literal("called"), Type.Literal("done"), Type.Literal("skipped"), Type.Literal("cancelled")],
  { description: "called: it's their turn. skipped: they weren't there; the desk can bring them back" },
);

export const QueueRules = Strict({
  online: Type.Boolean({ description: "Customers can take a token themselves" }),
  perDay: Type.Integer({ minimum: 1, maximum: 200, description: "Online tokens a day for each person" }),
  minutes: Type.Integer({ minimum: 1, maximum: 120, description: "Rough minutes for each customer" }),
});
const queueFields = {
  staff: Strict({ id: ObjectIdString, name: Type.String(), title: Nullable(Type.String()) }),
  current: Nullable(Type.Integer(), { description: "The token whose turn it is" }),
  waiting: Count,
  waitMinutes: Type.Integer({ minimum: 0, description: "Roughly how long a new token waits" }),
  paused: Nullable(Type.String(), { description: "Why the queue is on hold" }),
};
export const Queue = Envelope(
  Strict({
    place: Strict({ id: ObjectIdString, name: Type.String() }),
    day: Type.String(),
    online: Type.Boolean(),
    queues: Type.Array(
      Strict({ ...queueFields, canTake: Type.Boolean(), whyNot: Nullable(Type.String({ description: "Why no token can be taken now" })) }),
      { description: "Token numbers only, never names: safe for a waiting room screen" },
    ),
  }),
);
export const MyToken = Strict({
  id: ObjectIdString,
  place: Strict({ id: ObjectIdString, name: Type.String() }),
  staff: Strict({ id: ObjectIdString, name: Type.String() }),
  number: Type.Integer(),
  status: TokenStatus,
  current: Nullable(Type.Integer()),
  ahead: Count,
  waitMinutes: Count,
  paused: Nullable(Type.String()),
});
export type MyToken = Static<typeof MyToken>;
export const MyTokenOne = Envelope(MyToken);
export const MyTokenList = ListEnvelope(MyToken);
export const TakeBody = Strict({ staffId: ObjectIdString, name: Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: "Who it's for; you when left out" })) });

export const DeskToken = Strict({
  id: ObjectIdString,
  number: Type.Integer(),
  name: Type.String(),
  phone: Nullable(Type.String()),
  online: Type.Boolean({ description: "Taken by the customer; false for a walk-in" }),
  urgent: Type.Boolean(),
  status: TokenStatus,
});
export const DeskQueue = Envelope(
  Strict({
    place: Strict({ id: ObjectIdString, name: Type.String() }),
    day: Type.String(),
    rules: QueueRules,
    queues: Type.Array(Strict({ ...queueFields, tokens: Type.Array(DeskToken, { description: "In the order they'll be seen" }) })),
  }),
);
export const DeskTokenOne = Envelope(DeskToken);
export const WalkInBody = Strict({
  staffId: ObjectIdString,
  name: Type.String({ minLength: 1, maxLength: 80 }),
  phone: Type.Optional(Type.String({ pattern: "^[6-9]\\d{9}$" })),
  urgent: Type.Optional(Type.Boolean({ description: "Seen before everyone waiting" })),
});
export const NextBody = Strict({
  staffId: ObjectIdString,
  current: Nullable(ObjectIdString, { description: "The called token's id you see, so two people pressing Next together move the queue once" }),
});
export const PauseBody = Strict({ staffId: ObjectIdString, paused: Nullable(Type.String({ minLength: 2, maxLength: 80, description: "Customers see it, such as Back at 5 pm" })) });
export const TokenActionBody = Strict({
  action: Type.Union([Type.Literal("skip"), Type.Literal("recall"), Type.Literal("done"), Type.Literal("urgent"), Type.Literal("cancel")]),
});
