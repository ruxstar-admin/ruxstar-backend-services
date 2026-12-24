import { Type, type Static } from "typebox";
import { DateTime, Envelope, ListEnvelope, ObjectIdString, PageQuery, Strict } from "../../contracts/common.js";
import { AmbassadorCard } from "./college-contracts.js";
import { Author, Photo } from "./contracts.js";
import { Institution, InstitutionStatus, InstitutionType, JoinBody } from "./institution-contracts.js";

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
