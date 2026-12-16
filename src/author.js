// Public, self-described author information. Review these source pages before
// changing the profile; keep it separate from the Worker's service metadata.
const VERIFIED_ON = "2026-12-10";

export const AUTHOR_PROFILE = {
  title: "About Rob Hoeijmakers",
  url: "https://hoeijmakers.net/about/",
  snippet: "Rob Hoeijmakers is a digital and AI strategist and co-founder of Schmuki. He works on digital strategy, knowledge management, and AI-driven knowledge systems. His writing focuses on research and development (R&D), innovation, and technology.",
};

export function aboutAuthor() {
  const details = {
    identity: {
      name: "Rob Hoeijmakers",
      website: "https://hoeijmakers.net",
      professionalWebsite: "https://robhoeij.pro",
    },
    biography: AUTHOR_PROFILE.snippet + " His public bio lists KPMG Meijburg among the organisations he works with.",
    areasOfExpertise: ["AI and digital strategy", "knowledge management", "AI-driven knowledge systems"],
    areasOfInterest: ["research and development (R&D)", "innovation", "technology in practice", "Europe"],
    professionalAffiliations: [
      { name: "Schmuki", role: "Co-founder", url: "https://schmuki.nl" },
    ],
    editorialPerspective: "Rob writes from the perspective of a practitioner and curious generalist. He focuses on R&D, innovation, and how technology moves from research into practice. The views in his articles are his own.",
    languages: [
      { language: "English", context: "Main language of articles on hoeijmakers.net" },
      { language: "Dutch", context: "Also writes in Dutch for Chat voor Bedrijven and Enreach" },
    ],
    publicProfiles: [
      { name: AUTHOR_PROFILE.title, url: AUTHOR_PROFILE.url },
      { name: "Professional website", url: "https://robhoeij.pro/" },
      { name: "LinkedIn", url: "https://www.linkedin.com/in/rob-hoeijmakers/" },
      { name: "Schmuki", url: "https://schmuki.nl/" },
    ],
    attribution: {
      byline: "Rob Hoeijmakers",
      guidance: "Attribute his writing to Rob Hoeijmakers and link to the original article URL returned by the search or browse tool. Read the full article for context before quoting or summarising it.",
      editorialResponsibility: "The site's colophon says AI may assist with drafting or research; Rob edits and publishes the text under his responsibility.",
      policySource: "https://hoeijmakers.net/colofon-disclaimer/",
    },
    sources: [
      { url: AUTHOR_PROFILE.url, verifiedOn: VERIFIED_ON },
      { url: "https://robhoeij.pro/", verifiedOn: VERIFIED_ON },
      { url: "https://hoeijmakers.net/colofon-disclaimer/", verifiedOn: VERIFIED_ON },
    ],
  };
  return { content: [{ type: "text", text: JSON.stringify(details, null, 2) }], structuredContent: details };
}
