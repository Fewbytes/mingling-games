// Badge catalog for the badge-trading mode. Dependency-free: runs in Workers and
// is copied to dist/badges.js for browser pages.
// icon is an emoji string, or 'si:<simple-icons slug>' for a brand icon served at /badges/<slug>.svg.

const b = (pack, slug, label, icon) => ({ id: `${pack}.${slug}`, label, icon });
const s = (pack, slug, label, slugs) => ({ id: `${pack}-set.${slug}`, label, badges: slugs.map((x) => `${pack}.${x}`) });
const si = (pack, list) => list.map(([slug, label]) => b(pack, slug, label, `si:${slug}`));

export const PACKS = {
  emoji: {
    id: 'emoji',
    label: 'Emoji',
    badges: [
      b('emoji', 'fox', 'Fox', '🦊'),
      b('emoji', 'panda', 'Panda', '🐼'),
      b('emoji', 'penguin', 'Penguin', '🐧'),
      b('emoji', 'lion', 'Lion', '🦁'),
      b('emoji', 'octopus', 'Octopus', '🐙'),
      b('emoji', 'unicorn', 'Unicorn', '🦄'),
      b('emoji', 'coffee', 'Coffee', '☕'),
      b('emoji', 'donut', 'Donut', '🍩'),
      b('emoji', 'croissant', 'Croissant', '🥐'),
      b('emoji', 'pizza', 'Pizza', '🍕'),
      b('emoji', 'taco', 'Taco', '🌮'),
      b('emoji', 'cactus', 'Cactus', '🌵'),
      b('emoji', 'guitar', 'Guitar', '🎸'),
      b('emoji', 'rocket', 'Rocket', '🚀'),
      b('emoji', 'ufo', 'UFO', '🛸'),
      b('emoji', 'alien', 'Alien', '👽'),
      b('emoji', 'robot', 'Robot', '🤖'),
      b('emoji', 'dice', 'Dice', '🎲'),
      b('emoji', 'rainbow', 'Rainbow', '🌈'),
    ],
    sets: [
      s('emoji', 'coffee-break', 'Coffee break', ['coffee', 'donut', 'croissant']),
      s('emoji', 'zoo', 'Zoo', ['fox', 'panda', 'penguin']),
      s('emoji', 'space', 'Space race', ['rocket', 'ufo', 'alien']),
      s('emoji', 'fiesta', 'Fiesta', ['taco', 'cactus', 'guitar']),
    ],
  },
  oss: {
    id: 'oss',
    label: 'Open source classics',
    badges: si('oss', [
      ['linux', 'Linux'], ['gnu', 'GNU'], ['freebsd', 'FreeBSD'], ['git', 'Git'],
      ['vim', 'Vim'], ['neovim', 'Neovim'], ['gnuemacs', 'Emacs'],
      ['debian', 'Debian'], ['ubuntu', 'Ubuntu'], ['archlinux', 'Arch Linux'],
      ['nginx', 'nginx'], ['apache', 'Apache'], ['firefoxbrowser', 'Firefox'],
      ['libreoffice', 'LibreOffice'], ['gimp', 'GIMP'], ['blender', 'Blender'],
      ['vlcmediaplayer', 'VLC'], ['wireshark', 'Wireshark'],
    ]),
    sets: [
      s('oss', 'editor-wars', 'Editor wars', ['vim', 'neovim', 'gnuemacs']),
      s('oss', 'distros', 'Distro hopper', ['debian', 'ubuntu', 'archlinux']),
      s('oss', 'unix', 'Unix roots', ['linux', 'gnu', 'freebsd']),
      s('oss', 'creative', 'Creative suite', ['gimp', 'blender', 'vlcmediaplayer']),
    ],
  },
  languages: {
    id: 'languages',
    label: 'Programming languages',
    badges: [
      ...si('languages', [
        ['python', 'Python'], ['rust', 'Rust'], ['go', 'Go'], ['zig', 'Zig'], ['c', 'C'],
        ['cplusplus', 'C++'], ['typescript', 'TypeScript'], ['javascript', 'JavaScript'],
        ['php', 'PHP'], ['ruby', 'Ruby'], ['elixir', 'Elixir'], ['haskell', 'Haskell'],
        ['ocaml', 'OCaml'], ['clojure', 'Clojure'], ['kotlin', 'Kotlin'], ['scala', 'Scala'],
        ['swift', 'Swift'], ['lua', 'Lua'],
      ]),
      b('languages', 'java', 'Java', '☕'), // no Java icon in simple-icons
    ],
    sets: [
      s('languages', 'systems', 'Systems', ['rust', 'go', 'zig']),
      s('languages', 'functional', 'Functional', ['haskell', 'elixir', 'ocaml']),
      s('languages', 'web', 'Web', ['javascript', 'typescript', 'ruby']),
      s('languages', 'jvm', 'JVM', ['java', 'kotlin', 'scala']),
    ],
  },
  databases: {
    id: 'databases',
    label: 'Databases & data',
    badges: si('databases', [
      ['postgresql', 'PostgreSQL'], ['mysql', 'MySQL'], ['mariadb', 'MariaDB'], ['sqlite', 'SQLite'],
      ['redis', 'Redis'], ['mongodb', 'MongoDB'], ['apachecassandra', 'Cassandra'], ['scylladb', 'ScyllaDB'],
      ['neo4j', 'Neo4j'], ['cockroachlabs', 'CockroachDB'], ['elasticsearch', 'Elasticsearch'],
      ['opensearch', 'OpenSearch'], ['influxdb', 'InfluxDB'], ['clickhouse', 'ClickHouse'],
      ['duckdb', 'DuckDB'], ['apachekafka', 'Kafka'], ['apachespark', 'Spark'],
    ]),
    sets: [
      s('databases', 'sql', 'SQL', ['postgresql', 'mysql', 'sqlite']),
      s('databases', 'nosql', 'NoSQL', ['redis', 'mongodb', 'apachecassandra']),
      s('databases', 'analytics', 'Analytics', ['clickhouse', 'duckdb', 'apachekafka']),
      s('databases', 'search', 'Search', ['elasticsearch', 'opensearch', 'influxdb']),
    ],
  },
  cloudnative: {
    id: 'cloudnative',
    label: 'Cloud native',
    badges: si('cloudnative', [
      ['docker', 'Docker'], ['podman', 'Podman'], ['kubernetes', 'Kubernetes'], ['helm', 'Helm'],
      ['argo', 'Argo'], ['terraform', 'Terraform'], ['opentofu', 'OpenTofu'], ['pulumi', 'Pulumi'],
      ['ansible', 'Ansible'], ['prometheus', 'Prometheus'], ['grafana', 'Grafana'],
      ['opentelemetry', 'OpenTelemetry'], ['jaeger', 'Jaeger'], ['envoyproxy', 'Envoy'],
      ['istio', 'Istio'], ['linkerd', 'Linkerd'], ['cilium', 'Cilium'], ['nodedotjs', 'Node.js'],
      ['githubactions', 'GitHub Actions'],
    ]),
    sets: [
      s('cloudnative', 'containers', 'Containers', ['docker', 'kubernetes', 'helm']),
      s('cloudnative', 'iac', 'Infrastructure as code', ['terraform', 'opentofu', 'ansible']),
      s('cloudnative', 'observability', 'Observability', ['prometheus', 'grafana', 'opentelemetry']),
      s('cloudnative', 'mesh', 'Service mesh', ['envoyproxy', 'istio', 'cilium']),
    ],
  },
  hobbies: {
    id: 'hobbies',
    label: 'Hobbies',
    badges: [
      b('hobbies', 'music', 'Music', '🎸'),
      b('hobbies', 'hiking', 'Hiking', '⛰️'),
      b('hobbies', 'climbing', 'Climbing', '🧗'),
      b('hobbies', 'running', 'Running', '🏃'),
      b('hobbies', 'cycling', 'Cycling', '🚴'),
      b('hobbies', 'surfing', 'Surfing', '🏄'),
      b('hobbies', 'yoga', 'Yoga', '🧘'),
      b('hobbies', 'chess', 'Chess', '♟️'),
      b('hobbies', 'gaming', 'Gaming', '🎮'),
      b('hobbies', 'board-games', 'Board games', '🎲'),
      b('hobbies', 'photography', 'Photography', '📷'),
      b('hobbies', 'cooking', 'Cooking', '🍳'),
      b('hobbies', 'crafts', 'Crafts', '🧶'),
      b('hobbies', 'gardening', 'Gardening', '🌱'),
      b('hobbies', 'reading', 'Reading', '📚'),
      b('hobbies', 'travel', 'Travel', '✈️'),
      b('hobbies', 'dogs', 'Dogs', '🐶'),
      b('hobbies', 'cats', 'Cats', '🐱'),
    ],
    sets: [
      s('hobbies', 'outdoors', 'Outdoors', ['hiking', 'climbing', 'cycling']),
      s('hobbies', 'makers', 'Makers', ['crafts', 'cooking', 'gardening']),
      s('hobbies', 'game-night', 'Game night', ['chess', 'gaming', 'board-games']),
      s('hobbies', 'cozy', 'Cozy evening', ['reading', 'cats', 'music']),
    ],
  },
};

export const DEFAULT_PACKS = ['emoji'];

const MAX_CUSTOM = 50;
const MAX_CUSTOM_SETS = 20;
const DEFAULT_ICON = '⭐';

function cleanLabel(v) {
  return String(v ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24)
    .trim();
}

function cleanIcon(v) {
  const icon = String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  if (!icon || icon.length > 8 || /[<>]/.test(icon) || icon.startsWith('si:')) return DEFAULT_ICON;
  return icon;
}

function slugify(v) {
  return String(v).toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
}

// Build an event's badge catalog from pack ids plus operator customisations.
export const ROLES = ['sponsor', 'speaker', 'organizer'];

export function buildCatalog({ packs = DEFAULT_PACKS, custom = [], rare = [], sets = [] } = {}) {
  const badges = [];
  const outSets = [];
  const seen = new Set();
  for (const pid of new Set(Array.isArray(packs) ? packs : [])) {
    const pack = Object.hasOwn(PACKS, pid) ? PACKS[pid] : null;
    if (!pack) continue;
    for (const x of pack.badges) {
      if (seen.has(x.id)) continue;
      seen.add(x.id);
      badges.push({ id: x.id, label: x.label, icon: x.icon });
    }
    for (const x of pack.sets) outSets.push({ id: x.id, label: x.label, badges: [...x.badges] });
  }

  let added = 0;
  for (const c of Array.isArray(custom) ? custom : []) {
    if (added >= MAX_CUSTOM) break;
    const label = cleanLabel(c?.label);
    if (!label) continue;
    const id = `custom.${slugify(label) || `badge-${added + 1}`}`;
    if (seen.has(id)) continue;
    seen.add(id);
    // Role badges (sponsor booth, speaker, organizer) are held only by the
    // people the operator assigns, and are copied, not moved, when traded.
    const role = ROLES.includes(c?.role) ? c.role : null;
    badges.push({ id, label, icon: cleanIcon(c?.icon), ...(role && { role }) });
    added++;
  }

  const rareIds = new Set(Array.isArray(rare) ? rare : []);
  const catalog = badges.map((x) => ({ ...x, rare: rareIds.has(x.id) }));

  const setIds = new Set(outSets.map((x) => x.id));
  let customSets = 0;
  for (const cs of Array.isArray(sets) ? sets : []) {
    if (customSets >= MAX_CUSTOM_SETS) break;
    const label = cleanLabel(cs?.label);
    const slug = slugify(label);
    if (!slug) continue;
    const id = `custom-set.${slug}`;
    if (setIds.has(id)) continue;
    const ids = [...new Set(Array.isArray(cs.badges) ? cs.badges : [])].filter((x) => seen.has(x));
    if (ids.length < 2 || ids.length > 6) continue;
    setIds.add(id);
    outSets.push({ id, label, badges: ids });
    customSets++;
  }

  if (catalog.length < 6) throw new Error('No badges');
  return { badges: catalog, sets: outSets };
}

export function iconUrl(icon) {
  return typeof icon === 'string' && icon.startsWith('si:') ? `/badges/${icon.slice(3)}.svg` : null;
}
