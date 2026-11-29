// Reddit posts carry no links. A source's bare domain in a sentence (github.com, news.ycombinator.com) is its name, not a link: it is
// written as a name once, then the same strict check decides. An address with a scheme, a path or an IP stays an address and is refused.
const BRANDS = { github: "GitHub", gitlab: "GitLab", youtube: "YouTube", openai: "OpenAI", huggingface: "Hugging Face", arxiv: "arXiv",
  ycombinator: "Y Combinator", techcrunch: "TechCrunch", theverge: "The Verge", venturebeat: "VentureBeat", linkedin: "LinkedIn",
  deepmind: "DeepMind", stackoverflow: "Stack Overflow" };
const LANGUAGES = new Set(["js", "ts", "py", "rs", "cpp"]);
// Only real zones: a missing space («works.Next») is not a domain and stays for the strict check.
const ZONES = new Set(("com org net io ai dev app co me tv info biz edu gov news blog tech cloud xyz site online so sh gg to fm ly us uk de fr ua eu in ca au jp cn kr nl se ch it es pl "
  + "js ts py rs cpp").split(" "));
const SECOND_LEVEL = new Set(["co", "com", "org", "net", "gov", "edu", "ac"]);
const DOMAIN = /(?<![\p{L}\p{N}_@./:-])(?:www\.)?((?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+\p{L}{2,63})(?![\p{L}\p{N}_-]|[/:?#]\S|\.[\p{L}\p{N}])/giu;

export function brandNames(text) {
  return `${text ?? ""}`.replace(DOMAIN, (match, domain) => {
    const parts = domain.split("."), suffix = parts.pop().toLowerCase();
    if (!ZONES.has(suffix)) return match;
    if (parts.length > 1 && suffix.length === 2 && SECOND_LEVEL.has(parts[parts.length - 1].toLowerCase())) parts.pop();
    const name = parts[parts.length - 1];
    if (LANGUAGES.has(suffix) && parts.length === 1) return `${name} ${suffix.toUpperCase()}`;
    return BRANDS[name.toLowerCase()] || name.charAt(0).toUpperCase() + name.slice(1);
  });
}
