import { Type, type Static } from "typebox";
import { DateTime, Envelope, ListEnvelope, ObjectIdString, PageQuery, Strict } from "../../contracts/common.js";
import { PostOffer, TagBody } from "./offer-contracts.js";
import { Photo } from "./photo-contract.js";
export { Photo };

export const POST_TEXT_MAX = 500;
export const POST_PHOTOS_MAX = 4;
export const COMMENT_TEXT_MAX = 300;

export const PostKind = Type.Union([Type.Literal("personal"), Type.Literal("business")]);
export const PostVisibility = Type.Union([Type.Literal("public"), Type.Literal("members")], {
  description:
    "public: anyone can read it. members: only its community's current members, not people waiting to join; leaving or being removed " +
    "takes it away at once, from its author too. Only posts in a community can be members-only",
});

export const Author = Strict({
  id: ObjectIdString,
  name: Type.String(),
  username: Type.String(),
  avatarUrl: Type.Union([Type.String(), Type.Null()]),
  vendor: Type.Boolean(),
  verified: Type.Boolean({ description: "Identity verified by Ruxstar" }),
});

export const PostBusiness = Strict({
  id: ObjectIdString,
  name: Type.String(),
  module: Type.Union([
    Type.Literal("pod"),
    Type.Literal("events"),
    Type.Literal("coaching"),
    Type.Literal("stays"),
    Type.Literal("turf"),
    Type.Literal("shop"),
    Type.Literal("grocery"),
    Type.Literal("gigs"),
    Type.Literal("salon"),
    Type.Literal("clinic"),
    Type.Literal("halls"),
    Type.Literal("gym"),
  ]),
  orderable: Type.Boolean({ description: "A live print shop: show Order, which opens its order page" }),
  listing: Type.Union([ObjectIdString, Type.Null()], {
    description: "The id of its public page in its module (the ground, course, gym and so on), while people can open it. Null when it is closed, or has more than one page.",
  }),
});

export const Post = Strict({
  id: ObjectIdString,
  author: Author,
  kind: PostKind,
  business: Type.Union([PostBusiness, Type.Null()], { description: "The business a business post is for" }),
  text: Type.String(),
  media: Type.Array(Photo),
  counts: Strict({ likes: Type.Integer(), comments: Type.Integer() }),
  createdAt: DateTime,
  editedAt: Type.Union([DateTime, Type.Null()]),
  likedByMe: Type.Boolean(),
  savedByMe: Type.Boolean(),
  mine: Type.Boolean(),
  communityId: Type.Union([ObjectIdString, Type.Null()], { description: "The community it was posted in. Null on a profile post." }),
  visibility: PostVisibility,
  announcement: Type.Boolean({ description: "Marked as an announcement by its community's admins" }),
  community: Type.Union([Strict({ id: ObjectIdString, name: Type.String() }), Type.Null()], { description: "The community it was posted in, to show whose post it is" }),
  event: Type.Union(
    [
      Strict({
        id: ObjectIdString,
        title: Type.String(),
        startsAt: DateTime,
        status: Type.Union([Type.Literal("open"), Type.Literal("sold_out"), Type.Literal("ended"), Type.Literal("cancelled")]),
      }),
      Type.Null(),
    ],
    { description: "The event it is about. Only an `open` one can be booked. Null when there is none, or the reader can't see it." },
  ),
  offer: Type.Optional(
    Type.Union([PostOffer, Type.Null()], { description: "What the business sells that it is about, at today's price and stock. Null when there is none, or it's no longer sold" }),
  ),
});
export type Post = Static<typeof Post>;
export const PostResult = Envelope(Post);
export const PostList = ListEnvelope(Post);

export const Comment = Strict({
  id: ObjectIdString,
  author: Author,
  text: Type.String(),
  createdAt: DateTime,
  editedAt: Type.Union([DateTime, Type.Null()], { description: "When the author last changed the text" }),
  mine: Type.Boolean(),
});
export type Comment = Static<typeof Comment>;
export const CommentResult = Envelope(Comment);
export const CommentList = ListEnvelope(Comment);

export const Upload = Strict({ id: ObjectIdString, ...Photo.properties });
export const UploadResult = Envelope(Upload);

export const PostCreate = Strict({
  text: Type.String({ maxLength: POST_TEXT_MAX }),
  mediaIds: Type.Optional(Type.Array(ObjectIdString, { maxItems: POST_PHOTOS_MAX, uniqueItems: true })),
  kind: Type.Optional(PostKind),
  businessId: Type.Optional(
    Type.Union([ObjectIdString, Type.Null()], {
      description: "Business posts only: which of your businesses, or a business whose team you post for. Picked for you when you own just one.",
    }),
  ),
  communityId: Type.Optional(
    ObjectIdString,
  ),
  visibility: Type.Optional(PostVisibility),
  eventId: Type.Optional(ObjectIdString),
  tag: Type.Optional(TagBody),
  announcement: Type.Optional(
    Type.Boolean({ description: "Community posts only, by its admins (a club's heads in a club): an announcement, which its members are told about" }),
  ),
});
export const PostPatch = Strict({
  text: Type.String({ maxLength: POST_TEXT_MAX }),
  visibility: Type.Optional(PostVisibility),
});
export const CommentCreate = Strict({ text: Type.String({ minLength: 1, maxLength: COMMENT_TEXT_MAX }) });
export const CommentPatch = CommentCreate;

export const ReportReason = Type.Union(["spam", "fake", "abuse", "undelivered", "other"].map((r) => Type.Literal(r)));
export const ReportBody = Strict({ reason: ReportReason });

export const IdParams = Strict({ id: ObjectIdString });
export const UserParams = Strict({ ref: Type.String({ minLength: 3, maxLength: 24, description: "A username, or a user id" }) });
export const Page = Strict(PageQuery);
export const UserPostsQuery = Strict({
  ...PageQuery,
  kind: Type.Optional(PostKind),
  business: Type.Optional(ObjectIdString),
});
export const FeedTab = Type.Union([Type.Literal("for_you"), Type.Literal("following")]);
export const FeedQuery = Strict({
  ...PageQuery,
  tab: Type.Optional(FeedTab),
});

export const LikeState = Envelope(Strict({ likes: Type.Integer(), likedByMe: Type.Boolean() }));
export const SaveState = Envelope(Strict({ savedByMe: Type.Boolean() }));
export const HideState = Envelope(Strict({ notInterested: Type.Boolean() }));
const Interest = Type.Union([
  Type.Literal("pod"),
  Type.Literal("events"),
  Type.Literal("coaching"),
  Type.Literal("stays"),
  Type.Literal("turf"),
  Type.Literal("shop"),
  Type.Literal("gigs"),
  Type.Literal("salon"),
  Type.Literal("clinic"),
  Type.Literal("halls"),
  Type.Literal("gym"),
  Type.Literal("grocery"),
]);
export const INTERESTS: readonly { key: Static<typeof Interest>; label: string }[] = [
  { key: "events", label: "Events" },
  { key: "coaching", label: "Classes" },
  { key: "shop", label: "Shopping" },
  { key: "grocery", label: "Groceries" },
  { key: "pod", label: "Printing" },
  { key: "turf", label: "Sports" },
  { key: "gym", label: "Fitness" },
  { key: "salon", label: "Beauty" },
  { key: "clinic", label: "Health" },
  { key: "stays", label: "PGs and hostels" },
  { key: "halls", label: "Function halls" },
  { key: "gigs", label: "Freelance work" },
];
export const Interests = Envelope(
  Strict({ picked: Type.Array(Interest), options: Type.Array(Strict({ key: Interest, label: Type.String() }), { description: "Everything that can be picked, in order" }) }),
);
export const InterestsBody = Strict({ picked: Type.Array(Interest, { maxItems: 12, uniqueItems: true, description: "Replaces the list; empty clears it" }) });
export const Done = Envelope(Strict({ done: Type.Literal(true) }));
/** A report's answer: `reference` is what to quote to support. */
export const Reported = Envelope(Strict({ done: Type.Literal(true), reference: Type.String({ description: "For example RP-1A2B3C4D" }) }));
export const reportReference = (id: { toHexString(): string }) => `RP-${id.toHexString().slice(-8).toUpperCase()}`;

// People: follows, blocks and reports.

export const Person = Strict({
  ...Author.properties,
  followedByMe: Type.Boolean(),
  me: Type.Boolean({ description: "This is you" }),
});
export type Person = Static<typeof Person>;
export const PersonList = ListEnvelope(Person);

export const Relation = Strict({
  following: Type.Boolean({ description: "You follow them" }),
  followsMe: Type.Boolean(),
  blockedByMe: Type.Boolean(),
  counts: Strict({ followers: Type.Integer(), following: Type.Integer({ description: "How many people they follow" }) }),
});
export const RelationResult = Envelope(Relation);

export const UserReportReason = Type.Union(["spam", "fake", "abuse", "scam", "other"].map((r) => Type.Literal(r)));
export const UserReportBody = Strict({
  reason: UserReportReason,
  note: Type.Optional(Type.String({ maxLength: 300 })),
});
export const PersonParams = Strict({ id: ObjectIdString });
