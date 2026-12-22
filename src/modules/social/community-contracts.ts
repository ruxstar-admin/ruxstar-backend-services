import { Type, type Static } from "typebox";
import { DateTime, Envelope, ListEnvelope, ObjectIdString, PageQuery, Strict } from "../../contracts/common.js";
import { Author } from "./contracts.js";

export const COMMUNITY_NAME_MIN = 3;
export const COMMUNITY_NAME_MAX = 60;
export const COMMUNITY_ABOUT_MAX = 500;

export const CommunityRole = Type.Union([Type.Literal("admin"), Type.Literal("poster"), Type.Literal("member")]);

const Name = Type.String({ minLength: COMMUNITY_NAME_MIN, maxLength: COMMUNITY_NAME_MAX });
const About = Type.String({ maxLength: COMMUNITY_ABOUT_MAX });

export const CommunityCreate = Strict({ name: Name, about: Type.Optional(About) });
export const CommunityPatch = Strict({ name: Type.Optional(Name), about: Type.Optional(About) });
export const CommunityParams = Strict({ id: ObjectIdString });
export const CommunityMemberParams = Strict({ id: ObjectIdString, userId: ObjectIdString });
export const CommunityListQuery = Strict({
  ...PageQuery,
  q: Type.Optional(Type.String({ maxLength: COMMUNITY_NAME_MAX, description: "Communities whose name starts with this" })),
});
export const RoleBody = Strict({ role: CommunityRole });

export const Community = Strict({
  id: ObjectIdString,
  name: Type.String(),
  slug: Type.String(),
  about: Type.String(),
  memberCount: Type.Integer(),
  myRole: Type.Union([CommunityRole, Type.Null()], { description: "Your role here. Null when you are not a member." }),
  institutionId: Type.Union([ObjectIdString, Type.Null()], {
    description: "A club of this institution: only its linked students and verified representatives can join",
  }),
  createdAt: DateTime,
});
export type Community = Static<typeof Community>;
export const CommunityResult = Envelope(Community);
export const CommunityList = ListEnvelope(Community);

export const CommunityMember = Strict({
  ...Author.properties,
  role: CommunityRole,
  joinedAt: DateTime,
});
export const CommunityMemberList = ListEnvelope(CommunityMember);
