// Veille mensuelle des dépendances, lancée par .github/workflows/veille-dependances.yml.
// À exécuter depuis la racine du dépôt. Écrit un rapport Markdown dans le fichier passé
// en argument (vide s'il n'y a rien à signaler).
// Aucune dépendance : le workflow l'exécute sans `npm ci`.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const MOIS_DE_PREAVIS = 6;

const versionMajeure = (version) => version.split(".")[0];

const enFrancais = (date) =>
  new Date(date).toLocaleDateString("fr-FR", { dateStyle: "long", timeZone: "UTC" });

// ── Overrides ───────────────────────────────────────────────────────────────

// "minimatch@>=7 <11" désigne le paquet "minimatch" ; l'arobase initiale est celle d'un scope.
const nomDuPaquet = (cle) => cle.replace(/(?<!^)@.*$/, "");

// Chaque override est un chemin : { next: { postcss: "8" } } donne ["next", "postcss"].
// Les overrides @types/* alignent des versions entre elles, ils ne corrigent pas de faille.
export function overridesDeSecurite(pkg) {
  const parcourir = (overrides, parents) =>
    Object.entries(overrides).flatMap(([cle, valeur]) => {
      const chemin = [...parents, cle];
      if (typeof valeur === "object") return parcourir(valeur, chemin);
      return cle.startsWith("@types/") ? [] : [chemin];
    });
  return parcourir(pkg.overrides ?? {}, []);
}

export function sansOverride(pkg, chemin) {
  const retirer = (overrides, [cle, ...suite]) => {
    const copie = { ...overrides };
    if (suite.length > 0) copie[cle] = retirer(copie[cle], suite);
    if (suite.length === 0 || Object.keys(copie[cle]).length === 0) delete copie[cle];
    return copie;
  };
  return { ...pkg, overrides: retirer(pkg.overrides, chemin) };
}

// Dans `via`, un objet est un avis de sécurité ; une chaîne désigne un paquet touché par ricochet.
export function lireFailles(audit) {
  if (!audit.vulnerabilities) {
    throw new Error(`npm audit n'a pas abouti : ${audit.message ?? "réponse inattendue"}`);
  }
  return new Set(
    Object.values(audit.vulnerabilities)
      .flatMap(({ via }) => via)
      .filter((avis) => typeof avis === "object")
      .map((avis) => `${avis.name} ${avis.url}`)
  );
}

export function constatOverride(chemin, faillesAvant, faillesApres, lock) {
  if ([...faillesApres].some((faille) => !faillesAvant.has(faille))) return null;

  const paquet = nomDuPaquet(chemin.at(-1));
  const installe = Object.keys(lock.packages).some((dossier) =>
    dossier.endsWith(`node_modules/${paquet}`)
  );
  const raison = installe
    ? "aucune faille n'apparaît sans lui"
    : "ce paquet n'est plus installé";
  return `**Override \`${chemin.join(" > ")}\`** : peut être retiré de \`kdoapp/package.json\`, ${raison}.`;
}

// ── Fin de support ──────────────────────────────────────────────────────────

// Lit la version d'une image dans un Dockerfile (FROM) ou un fichier Compose (image:).
export function cycleImage(texte, image, motif) {
  const tag = texte.match(new RegExp(`^\\s*(?:FROM|image:)\\s+${image}:(\\S+)`, "m"))?.[1];
  const cycle = tag?.match(motif)?.[0];
  if (!cycle) throw new Error(`Version de l'image ${image} introuvable (tag : ${tag ?? "aucun"})`);
  return cycle;
}

function debutDuPreavis(fin) {
  const date = new Date(fin);
  const jour = date.getUTCDate();
  date.setUTCMonth(date.getUTCMonth() - MOIS_DE_PREAVIS);
  // Le 31 août moins six mois déborde en mars : on revient au dernier jour de février.
  if (date.getUTCDate() !== jour) date.setUTCDate(0);
  return date;
}

export function constatFinDeSupport(outil, cycle, releases, aujourdhui) {
  const nom = `${outil} ${cycle}`;
  const release = releases.find(
    ({ name, codename }) => name === cycle || codename?.toLowerCase() === cycle
  );
  if (!release) throw new Error(`${nom} est introuvable sur endoflife.date`);

  const fin = release.eolFrom;
  if (!fin) {
    // React n'annonce pas de date de fin : la fin du support actif est le seul signal disponible.
    return release.isEoas ? `**${nom}** : support actif terminé, aucune date de fin annoncée.` : null;
  }
  if (aujourdhui < debutDuPreavis(fin)) return null;
  return aujourdhui > new Date(fin)
    ? `**${nom}** : plus maintenu depuis le ${enFrancais(fin)}.`
    : `**${nom}** : fin de support le ${enFrancais(fin)}.`;
}

// ── Blocages (`ignore` de dependabot.yml) ───────────────────────────────────

const comparer = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

// Bornes [minimum inclus, maximum exclu] d'un comparateur semver comme "^7.1" ou "<6.1.0".
function bornes(comparateur, plage) {
  const lu = comparateur.match(/^(\^|~|>=|<=|>|<|=)?(\d+|[x*])(?:\.(\d+|[x*]))?(?:\.(\d+|[x*]))?$/);
  if (!lu) throw new Error(`Plage de versions non reconnue : ${plage}`);

  const [, operateur = "=", ...morceaux] = lu;
  const fixes = morceaux.filter((morceau) => /^\d+$/.test(morceau ?? "")).map(Number);
  const zero = [0, 0, 0];
  const infini = [Infinity, 0, 0];
  if (fixes.length === 0) return [zero, infini];

  const version = zero.map((_, i) => fixes[i] ?? 0);
  const suivante = (rang) => version.map((n, i) => (i < rang ? n : i === rang ? n + 1 : 0));
  const dernier = fixes.length - 1;
  const premierNonNul = fixes.findIndex((n) => n > 0);

  switch (operateur) {
    case ">=": return [version, infini];
    case ">": return [suivante(dernier), infini];
    case "<": return [zero, version];
    case "<=": return [zero, suivante(dernier)];
    case "^": return [version, suivante(premierNonNul === -1 ? dernier : premierNonNul)];
    case "~": return [version, suivante(Math.min(1, dernier))];
    default: return [version, suivante(dernier)];
  }
}

// Version stable acceptée par une plage semver ? Échoue sur une syntaxe inconnue.
export function accepte(plage, version) {
  const cible = version.split(".").map(Number);
  return plage
    .split("||")
    .map((alternative) =>
      alternative
        .trim()
        .replace(/([<>=^~])\s+/g, "$1")
        .split(/\s+/)
        .map((comparateur) => bornes(comparateur, plage))
    )
    .some((comparateurs) =>
      comparateurs.every(([min, max]) => comparer(cible, min) >= 0 && comparer(cible, max) < 0)
    );
}

// Lecture volontairement stricte, faute d'analyseur YAML : `versions: [">=X"]` sur une ligne.
export function lireIgnores(yaml) {
  const lignes = yaml.split("\n").filter((ligne) => !ligne.trim().startsWith("#"));
  const [, ...blocs] = lignes.join("\n").split(/^\s*- dependency-name:/m);
  return blocs.map((bloc) => {
    const nom = bloc.match(/^\s*["']?([^"'\s]+)/)?.[1];
    const plage = bloc.match(/^\s*versions:\s*\[\s*["']([^"']+)["']\s*\]/m)?.[1];
    if (!plage) throw new Error(`L'ignore ${nom} doit indiquer versions: [">=X"] dans dependabot.yml`);
    return { nom, plage };
  });
}

export function ignoresSansControle(ignores, controles) {
  return ignores.map(({ nom }) => nom).filter((nom) => !controles.includes(nom));
}

export function constatTypeScript(versions, plageBloquee, plages) {
  for (const [nom, plage] of Object.entries(plages)) {
    if (!plage) throw new Error(`${nom} ne déclare plus de plage pour typescript`);
  }
  const possible = versions
    .filter((version) => /^\d+\.\d+\.\d+$/.test(version))
    .filter((version) =>
      [plageBloquee, ...Object.values(plages)].every((plage) => accepte(plage, version))
    )
    .sort((a, b) => comparer(a.split(".").map(Number), b.split(".").map(Number)))
    .at(-1);
  if (!possible) return null;

  const paquets = Object.keys(plages).map((nom) => `\`${nom}\``).join(" et ");
  return `**TypeScript ${possible}** : accepté par ${paquets}, la mise à jour peut être faite. Retirer alors \`typescript\` des \`ignore\` de \`.github/dependabot.yml\`.`;
}

export function constatTypesNode(node, versionTypes, plageBloquee) {
  const types = versionMajeure(versionTypes);
  if (types === node && !accepte(plageBloquee, `${node}.0.0`)) return null;
  return `**Node ${node}** : \`@types/node\` est en version ${types}. Les aligner, avec \`versions: [">=${Number(node) + 1}"]\` dans les \`ignore\` de \`.github/dependabot.yml\`.`;
}

// Un `ignore` rend Dependabot muet : chacun doit avoir ici le contrôle de sa condition de sortie.
export const CONTROLES_DES_IGNORES = {
  typescript: async (plageBloquee) => {
    const { versions } = await lireJson("https://registry.npmjs.org/typescript", {
      Accept: "application/vnd.npm.install-v1+json", // version allégée du document
    });
    const plages = {};
    for (const nom of ["typescript-eslint", "eslint-config-next"]) {
      const { peerDependencies } = await lireJson(`https://registry.npmjs.org/${nom}/latest`);
      plages[nom] = peerDependencies?.typescript;
    }
    return constatTypeScript(Object.keys(versions), plageBloquee, plages);
  },
  "@types/node": (plageBloquee, { dockerfileFront, installee }) =>
    constatTypesNode(
      cycleImage(dockerfileFront, "node", /^\d+/),
      installee("@types/node"),
      plageBloquee
    ),
};

// ── Rapport et exécution ────────────────────────────────────────────────────

export function redigerRapport(constats, pannes) {
  if (constats.length === 0) return "";
  const liste = constats.map((constat) => `- ${constat}\n`).join("");
  const avertissement = pannes
    ? `\n⚠️ Rapport incomplet, contrôles en panne : ${pannes}. Voir le log du workflow.\n`
    : "";
  return `Points à examiner, relevés par la veille mensuelle :\n\n${liste}${avertissement}\nCe texte est remplacé à chaque passage. Fermer l'issue une fois les points traités.\n`;
}

function npm(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile("npm", args, { cwd, maxBuffer: 64 * 1024 * 1024 }, (erreur, stdout, stderr) => {
      // `npm audit` sort en code 1 dès qu'il trouve une faille : son JSON reste exploitable.
      if (erreur && !(args[0] === "audit" && stdout)) {
        reject(new Error(`npm ${args[0]} a échoué : ${stderr || erreur.message}`));
      } else {
        resolve(stdout);
      }
    });
  });
}

async function lireJson(url, headers = {}) {
  let reponse;
  try {
    reponse = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  } catch (erreur) {
    throw new Error(`${url} est injoignable : ${erreur.cause?.message ?? erreur.message}`);
  }
  if (!reponse.ok) throw new Error(`${url} a répondu ${reponse.status}`);
  return reponse.json();
}

// `npmrc` conserve min-release-age : sans lui, npm retiendrait des versions trop récentes.
async function auditer(pkg, lock, npmrc) {
  const dossier = await mkdtemp(join(tmpdir(), "veille-"));
  try {
    await writeFile(join(dossier, ".npmrc"), npmrc);
    await writeFile(join(dossier, "package.json"), JSON.stringify(pkg));
    await writeFile(join(dossier, "package-lock.json"), JSON.stringify(lock));
    await npm(
      ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--loglevel=error"],
      dossier
    );
    return {
      failles: lireFailles(JSON.parse(await npm(["audit", "--json"], dossier))),
      lock: JSON.parse(await readFile(join(dossier, "package-lock.json"), "utf8")),
    };
  } finally {
    await rm(dossier, { recursive: true, force: true });
  }
}

async function main(fichierRapport) {
  const lire = (fichier) => readFile(fichier, "utf8");
  const pkg = JSON.parse(await lire("kdoapp/package.json"));
  const lock = JSON.parse(await lire("kdoapp/package-lock.json"));
  const npmrc = await lire("kdoapp/.npmrc");
  const dockerfileFront = await lire("kdoapp/Dockerfile");
  const dockerfileApi = await lire("server/Dockerfile");
  const compose = await lire("docker-compose.yml");
  const ignores = lireIgnores(await lire(".github/dependabot.yml"));
  const installee = (nom) => lock.packages[`node_modules/${nom}`].version;
  const aujourdhui = new Date();

  const finDeSupport = (outil, produit, lireCycle) => async () => {
    const cycle = lireCycle();
    const { result } = await lireJson(`https://endoflife.date/api/v1/products/${produit}`);
    return constatFinDeSupport(outil, cycle, result.releases, aujourdhui);
  };

  let reference;
  const controleOverride = (chemin) => async () => {
    reference ??= auditer(pkg, lock, npmrc);
    const avant = await reference;
    const apres = await auditer(sansOverride(pkg, chemin), lock, npmrc);
    return constatOverride(chemin, avant.failles, apres.failles, apres.lock);
  };

  const controles = [
    ...overridesDeSecurite(pkg).map(controleOverride),
    finDeSupport("Node.js", "nodejs", () => cycleImage(dockerfileFront, "node", /^\d+/)),
    finDeSupport("Alpine", "alpine-linux", () => cycleImage(dockerfileFront, "alpine", /^\d+\.\d+/)),
    finDeSupport("Next.js", "nextjs", () => versionMajeure(installee("next"))),
    finDeSupport("React", "react", () => versionMajeure(installee("react"))),
    finDeSupport("ESLint", "eslint", () => versionMajeure(installee("eslint"))),
    finDeSupport("Python", "python", () => cycleImage(dockerfileApi, "python", /^\d+\.\d+/)),
    finDeSupport("Debian", "debian", () => cycleImage(dockerfileApi, "python", /[a-z]+$/)),
    finDeSupport("PostgreSQL", "postgresql", () => cycleImage(compose, "postgres", /^\d+/)),
    ...ignores
      .filter(({ nom }) => CONTROLES_DES_IGNORES[nom])
      .map(({ nom, plage }) => () => CONTROLES_DES_IGNORES[nom](plage, { dockerfileFront, installee })),
    ...ignoresSansControle(ignores, Object.keys(CONTROLES_DES_IGNORES)).map((nom) => () => {
      throw new Error(`L'ignore ${nom} de dependabot.yml n'a aucun contrôle dans la veille`);
    }),
  ];

  // Un contrôle en panne ne doit ni masquer les autres, ni passer pour « rien à signaler ».
  const constats = [];
  let pannes = 0;
  for (const controle of controles) {
    try {
      constats.push(await controle());
    } catch (erreur) {
      console.error(`::error::${erreur.message.trim().replaceAll("\n", "%0A")}`);
      pannes += 1;
      process.exitCode = 1;
    }
  }

  const rapport = redigerRapport(constats.filter(Boolean), pannes);
  await writeFile(fichierRapport, rapport);
  console.log(`${controles.length} contrôles, dont ${pannes} en panne.`);
  console.log(rapport || "Aucun constat.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv[2] ?? "rapport.md");
}
