import { Type, type Static } from "typebox";
import { DateTime, Envelope, ListEnvelope, ObjectIdString, PageQuery, Strict } from "../../contracts/common.js";
import { AmbassadorCard } from "./college-contracts.js";
import { Author, Photo } from "./contracts.js";
import { Institution, InstitutionStatus, InstitutionType, JoinBody, Person } from "./institution-contracts.js";

export const COMMUNITY_NAME_MIN = 3;
export const COMMUNITY_NAME_MAX = 60;
export const COMMUNITY_ABOUT_MAX = 500;

export const CommunityRole = Type.Union([Type.Literal("admin"), Type.Literal("poster"), Type.Literal("member")]);
export const CommunityKind = Type.Union([Type.Literal("general"), Type.Literal("college"), Type.Literal("club")], {
  description:
    "`general`: anyone starts and joins one. `college`: a verified institution's own community; its admins are the institution's " +
    "verified representatives and its members its linked students. `club`: a community inside a college's, only for its students and representatives.",
});

const Name = Type.String({ minLength: COMMUNITY_NAME_MIN, maxLength: COMMUNITY_NAME_MAX });
const About = Type.String({ maxLength: COMMUNITY_ABOUT_MAX });

export const CommunityCreate = Strict({ name: Name, about: Type.Optional(About) });
export const CommunityPatch = Strict({ name: Type.Optional(Name), about: Type.Optional(About) });
export const CommunityParams = Strict({ id: ObjectIdString });
export const CommunityMemberParams = Strict({ id: ObjectIdString, userId: ObjectIdString });
export const CommunityListQuery = Strict({
  ...PageQuery,
  q: Type.Optional(Type.String({ maxLength: COMMUNITY_NAME_MAX, description: "Communities whose name starts with this" })),
  kind: Type.Optional(CommunityKind),
});
export const RoleBody = Strict({ role: CommunityRole });
export const CommunityJoinBody = Type.Union([JoinBody, Type.Null()], {
  description: "Only for a college community, where joining asks its representatives to link you as a student: the same details as POST /institutions/:id/join",
});

export const Community = Strict({
  id: ObjectIdString,
  name: Type.String(),
  slug: Type.String(),
  about: Type.String(),
  memberCount: Type.Integer(),
  myRole: Type.Union([CommunityRole, Type.Null()], { description: "Your role here. Null when you are not a member." }),
  kind: CommunityKind,
  institutionId: Type.Union([ObjectIdString, Type.Null()], {
    description: "The institution of a college community or a club. A club is only for its linked students and verified representatives.",
  }),
  parent: Type.Union([Strict({ id: ObjectIdString, name: Type.String(), slug: Type.String() }), Type.Null()], {
    description: "A club's college community. Null for other kinds.",
  }),
  college: Type.Union(
    [
      Strict({
        institutionId: ObjectIdString,
        type: InstitutionType,
        city: Type.String(),
        address: Type.String(),
        website: Type.Union([Type.String(), Type.Null()]),
        status: InstitutionStatus,
        logo: Type.Union([Photo, Type.Null()]),
        cover: Type.Union([Photo, Type.Null()]),
        studentCount: Type.Integer(),
        clubCount: Type.Integer(),
        me: Institution.properties.me,
      }),
      Type.Null(),
    ],
    { description: "The institution behind a college community. `suspended`: on hold, so no one joins and no clubs start. Null for other kinds." },
  ),
  ambassadors: Type.Array(AmbassadorCard, { description: "A college community's campus ambassadors, in position order. Empty for other kinds." }),
  admins: Type.Array(Person, { description: "Who runs a club, longest first, up to 6. Empty for other kinds." }),
  createdAt: DateTime,
});
export type Community = Static<typeof Community>;
export const CommunityResult = Envelope(Community);
export const CommunityList = ListEnvelope(Community);
export const CommunityJoinResult = Envelope(
  Strict({
    ...Community.properties,
    requested: Type.Boolean({
      description: "True when joining a college community asked its representatives to link you as a student: you are in once they approve",
    }),
  }),
);

export const CommunityMember = Strict({
  ...Author.properties,
  role: CommunityRole,
  joinedAt: DateTime,
});
export const CommunityMemberList = ListEnvelope(CommunityMember);

// Club proposals and heads.

export const CLUB_HEADS_MAX = 5;

export const ClubProposalStatus = Type.Union([Type.Literal("pending"), Type.Literal("approved"), Type.Literal("rejected")], {
  description: "`pending` waits for the college's verified representatives. A student has one pending proposal per college at a time.",
});
export const ClubProposalParams = Strict({ id: ObjectIdString, proposalId: ObjectIdString });
export const ClubProposalListQuery = Strict({ ...PageQuery, status: Type.Optional(ClubProposalStatus) });
export const ClubProposalApprove = Type.Union(
  [
    Strict({
      headId: Type.Optional(
        Type.String({ ...ObjectIdString, description: "Who runs the club: one of the institution's linked students or verified representatives. The proposer when left out." }),
      ),
    }),
    Type.Null(),
  ],
  { description: "Optional: the proposer runs the club unless you choose someone else" },
);
export const ClubProposal = Strict({
  id: ObjectIdString,
  communityId: Type.String({ ...ObjectIdString, description: "The college community the club is for" }),
  name: Type.String(),
  about: Type.String(),
  status: ClubProposalStatus,
  proposer: Person,
  head: Type.Union([Person, Type.Null()], { description: "Who runs the club approving made. Null until approved." }),
  club: Type.Union([Strict({ id: ObjectIdString, name: Type.String(), slug: Type.String() }), Type.Null()], {
    description: "The club approving made. Null until approved.",
  }),
  reason: Type.Union([Type.String(), Type.Null()], { description: "Why the representatives turned it down" }),
  decidedAt: Type.Union([DateTime, Type.Null()]),
  createdAt: DateTime,
});
export type ClubProposal = Static<typeof ClubProposal>;
export const ClubProposalResult = Envelope(ClubProposal);
export const ClubProposalList = ListEnvelope(ClubProposal);

export const ClubHeadsBody = Strict({
  userIds: Type.Array(ObjectIdString, {
    minItems: 1,
    maxItems: CLUB_HEADS_MAX,
    uniqueItems: true,
    description: "The club's heads from now on, each one of the institution's linked students or verified representatives",
  }),
});
export const CLUB_MONEY_MAX = 1_00_00_000_00;
export const ClubMoneyBody = Strict({
  kind: Type.Union([Type.Literal("budget"), Type.Literal("spent")], { description: "`budget`: money the college gives the club. `spent`: money the club used." }),
  amount: Type.Integer({ minimum: 100, maximum: CLUB_MONEY_MAX, description: "Amount in paise" }),
  note: Type.String({ minLength: 3, maxLength: 120, description: "What it is for" }),
});
export const ClubMoneyParams = Strict({ id: ObjectIdString, entryId: ObjectIdString });
const ClubMoney = Strict({
  id: ObjectIdString,
  kind: Type.Union([Type.Literal("budget"), Type.Literal("spent")]),
  amount: Type.Integer(),
  note: Type.String(),
  by: Person,
  at: DateTime,
  canRemove: Type.Boolean({ description: "Yours, or you represent the college" }),
});
export type ClubMoney = Static<typeof ClubMoney>;
export const ClubMoneyList = ListEnvelope(ClubMoney);
export const ClubBudgetResult = Envelope(
  Strict({
    budget: Type.Integer({ description: "All the college gave, in paise" }),
    spent: Type.Integer(),
    left: Type.Integer({ description: "budget - spent; below zero when the club spent more" }),
    canGive: Type.Boolean({ description: "You are one of the college's verified representatives" }),
  }),
);
export const ClubHeadsResult = Envelope(Type.Array(CommunityMember, { description: "The club's heads now, its admins" }));
