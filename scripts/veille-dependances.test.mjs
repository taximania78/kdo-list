import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import {
  accepte,
  CONTROLES_DES_IGNORES,
  constatFinDeSupport,
  constatOverride,
  constatTypeScript,
  constatTypesNode,
  cycleImage,
  ignoresSansControle,
  lireFailles,
  lireIgnores,
  overridesDeSecurite,
  redigerRapport,
  sansOverride,
} from "./veille-dependances.mjs";

const audit = (...failles) => ({
  vulnerabilities: Object.fromEntries(
    failles.map(([nom, url]) => [nom, { via: [{ name: nom, url }] }])
  ),
});

describe("overridesDeSecurite", () => {
  it("écarte les overrides d'alignement @types/*", () => {
    const pkg = { overrides: { "@types/react": "19.3.4", effect: "^3.22.1" } };
    assert.deepEqual(overridesDeSecurite(pkg), [["effect"]]);
  });

  it("descend dans les overrides imbriqués", () => {
    const pkg = { overrides: { next: { postcss: ">=8.5.10", "@types/x": "1" }, glob: "^15.0.14" } };
    assert.deepEqual(overridesDeSecurite(pkg), [["next", "postcss"], ["glob"]]);
  });

  it("accepte un package.json sans overrides", () => {
    assert.deepEqual(overridesDeSecurite({}), []);
  });
});

describe("sansOverride", () => {
  const pkg = { name: "x", overrides: { next: { postcss: "8", sharp: "1" }, glob: { minimatch: "11" } } };

  it("retire uniquement l'override demandé, sans modifier l'original", () => {
    assert.deepEqual(sansOverride(pkg, ["next", "postcss"]).overrides, {
      next: { sharp: "1" },
      glob: { minimatch: "11" },
    });
    assert.equal(pkg.overrides.next.postcss, "8");
  });

  it("retire le parent devenu vide", () => {
    assert.deepEqual(sansOverride(pkg, ["glob", "minimatch"]).overrides, {
      next: { postcss: "8", sharp: "1" },
    });
  });
});

describe("lireFailles", () => {
  it("retient les avis et ignore les paquets touchés par ricochet", () => {
    const resultat = lireFailles({
      vulnerabilities: {
        glob: { via: [{ name: "glob", url: "https://avis/1" }] },
        jest: { via: ["glob"] },
      },
    });
    assert.deepEqual([...resultat], ["glob https://avis/1"]);
  });

  it("échoue si npm audit n'a pas pu répondre", () => {
    assert.throws(() => lireFailles({ message: "ENOTFOUND", error: {} }), /npm audit.*ENOTFOUND/);
  });
});

describe("constatOverride", () => {
  const sain = lireFailles(audit());
  const lock = { packages: { "node_modules/glob": {}, "node_modules/next/node_modules/postcss": {} } };

  it("ne signale rien si une faille apparaît sans l'override", () => {
    const apres = lireFailles(audit(["glob", "https://avis/1"]));
    assert.equal(constatOverride(["glob"], sain, apres, lock), null);
  });

  it("signale un override imbriqué devenu inutile", () => {
    assert.match(
      constatOverride(["next", "postcss"], sain, sain, lock),
      /`next > postcss`.*aucune faille/
    );
  });

  it("n'est pas masqué par une faille déjà présente avant le retrait", () => {
    const avant = lireFailles(audit(["js-yaml", "https://avis/2"]));
    assert.match(constatOverride(["glob"], avant, avant, lock), /aucune faille/);
  });

  it("reconnaît un paquet dont l'override vise une plage de versions", () => {
    assert.match(constatOverride(["glob@>=9 <15"], sain, sain, lock), /aucune faille/);
  });

  it("précise quand le paquet n'est plus installé du tout", () => {
    assert.match(constatOverride(["@isaacs/x@1"], sain, sain, lock), /plus installé/);
  });
});

describe("cycleImage", () => {
  const dockerfile = "FROM node:24-alpine3.24 AS base\n# FROM alpine:3.10\nFROM alpine:3.24 AS runner\n";

  it("lit la version d'une image dans un Dockerfile", () => {
    assert.equal(cycleImage(dockerfile, "node", /^\d+/), "24");
    assert.equal(cycleImage(dockerfile, "alpine", /^\d+\.\d+/), "3.24");
  });

  it("lit la distribution en fin de tag", () => {
    assert.equal(cycleImage("FROM python:3.13-slim-trixie\n", "python", /[a-z]+$/), "trixie");
  });

  it("lit la version d'une image dans un fichier Compose", () => {
    assert.equal(cycleImage("  db:\n    image: postgres:17\n", "postgres", /^\d+/), "17");
  });

  it("échoue si l'image ou sa version est introuvable, plutôt que de se taire", () => {
    assert.throws(() => cycleImage(dockerfile, "python", /^\d+/), /python/);
    assert.throws(() => cycleImage("FROM node:lts\n", "node", /^\d+/), /node/);
  });
});

describe("constatFinDeSupport", () => {
  const releases = [
    { name: "24", codename: "Krypton", eolFrom: "2028-04-30", isEoas: true },
    { name: "19", codename: null, eolFrom: null, isEoas: false },
    { name: "18", codename: null, eolFrom: null, isEoas: true },
  ];
  const constat = (cycle, aujourdhui) =>
    constatFinDeSupport("Outil", cycle, releases, new Date(aujourdhui));

  it("se tait à plus de six mois de l'échéance", () => {
    assert.equal(constat("24", "2027-10-29"), null);
  });

  it("prévient six mois avant l'échéance", () => {
    assert.equal(constat("24", "2027-10-30"), "**Outil 24** : fin de support le 30 avril 2028.");
  });

  it("prévient six mois avant une fin de mois sans équivalent", () => {
    const fin = [{ name: "1", eolFrom: "2027-08-31" }];
    const le = (jour) => constatFinDeSupport("Outil", "1", fin, new Date(jour));
    assert.equal(le("2027-02-27"), null);
    assert.match(le("2027-02-28"), /31 août 2027/);
  });

  it("le dit quand l'échéance est passée", () => {
    assert.equal(constat("24", "2028-05-01"), "**Outil 24** : plus maintenu depuis le 30 avril 2028.");
  });

  it("retrouve une version par son nom de code", () => {
    assert.match(constat("krypton", "2028-05-01"), /Outil krypton.*plus maintenu/);
  });

  it("se tait si aucune date n'est annoncée et que le support est actif", () => {
    assert.equal(constat("19", "2027-01-02"), null);
  });

  it("signale la fin du support actif quand aucune date de fin n'existe", () => {
    assert.match(constat("18", "2027-01-02"), /Outil 18.*support actif terminé/);
  });

  it("échoue si la version est inconnue, plutôt que de se taire", () => {
    assert.throws(() => constat("99", "2027-01-02"), /Outil 99/);
  });
});

describe("accepte", () => {
  const cas = [
    [">=4.8.4 <6.1.0", "7.1.2", false],
    [">=4.8.4 <6.1.0", "6.0.3", true],
    [">=4.8.4 <7.2.0", "7.1.2", true],
    [">=4.8.4 <7.1.0", "7.1.2", false],
    [">=4.8.4 <6.1.0 || >=7.1.2 <7.2.0", "7.1.2", true],
    ["^5.0.0 || ^6.0.0", "7.1.2", false],
    ["^7.1.0", "7.2.0", true],
    ["^7.2.0", "7.1.2", false],
    ["^0.2.3", "0.3.0", false],
    ["~7.1", "7.1.2", true],
    ["~7.1", "7.2.0", false],
    ["~7", "7.2.0", true],
    ["7.x", "7.1.2", true],
    ["7.1", "7.2.0", false],
    ["7", "8.0.0", false],
    [">7", "7.1.2", false],
    [">7.1", "7.2.0", true],
    ["<=7", "7.1.2", true],
    ["<= 7.0", "7.1.2", false],
    ["<8", "7.1.2", true],
    ["*", "7.1.2", true],
  ];
  for (const [plage, version, attendu] of cas) {
    it(`${plage} ${attendu ? "accepte" : "refuse"} ${version}`, () => {
      assert.equal(accepte(plage, version), attendu);
    });
  }

  it("échoue sur une syntaxe inconnue, plutôt que de conclure", () => {
    assert.throws(() => accepte("4.8 - 7.1", "7.1.2"), /4\.8 - 7\.1/);
    assert.throws(() => accepte("workspace:*", "7.1.2"), /workspace/);
  });
});

describe("lireIgnores", () => {
  it("lit chaque paquet et sa plage, commentaires compris", () => {
    const yaml = `
    ignore:
      # - dependency-name: "ancien"
      - dependency-name: "typescript"
        # raison
        versions: [">=6.1.0"]
      - dependency-name: "@types/node"
        versions: [">=25"]
    `;
    assert.deepEqual(lireIgnores(yaml), [
      { nom: "typescript", plage: ">=6.1.0" },
      { nom: "@types/node", plage: ">=25" },
    ]);
  });

  it("refuse un ignore sans plage de versions", () => {
    const yaml = `
      - dependency-name: "eslint"
        update-types: ["version-update:semver-major"]
      - dependency-name: "typescript"
        versions: [">=6.1.0"]
    `;
    assert.throws(() => lireIgnores(yaml), /eslint.*versions/);
  });

  it("accepte un fichier sans ignore", () => {
    assert.deepEqual(lireIgnores("version: 2\n"), []);
  });
});

describe("ignoresSansControle", () => {
  it("désigne les ignores que rien ne surveille", () => {
    const ignores = [{ nom: "typescript" }, { nom: "eslint" }];
    assert.deepEqual(ignoresSansControle(ignores, ["typescript"]), ["eslint"]);
  });

  it("ne trouve rien dans le dependabot.yml du dépôt", async () => {
    const yaml = await readFile(new URL("../.github/dependabot.yml", import.meta.url), "utf8");
    const ignores = lireIgnores(yaml);
    assert.ok(ignores.length > 0);
    assert.deepEqual(ignoresSansControle(ignores, Object.keys(CONTROLES_DES_IGNORES)), []);
  });
});

describe("constatTypeScript", () => {
  const versions = ["6.0.3", "7.0.2", "7.1.2", "7.2.0-dev.20261217", "8.0.0"];
  const constat = (eslint, next = eslint) =>
    constatTypeScript(versions, ">=6.1.0", { "typescript-eslint": eslint, "eslint-config-next": next });

  it("se tait tant que les versions bloquées sont refusées", () => {
    assert.equal(constat(">=4.8.4 <6.1.0"), null);
  });

  it("se tait si un seul des deux paquets les accepte", () => {
    assert.equal(constat(">=4.8.4 <7.2.0", ">=4.8.4 <6.1.0"), null);
  });

  it("annonce la plus haute version stable acceptée par les deux, même si une plus récente existe", () => {
    assert.match(constat(">=4.8.4 <7.3.0"), /TypeScript 7\.1\.2.*typescript-eslint.*eslint-config-next/);
  });

  it("échoue si une plage manque, plutôt que de se taire", () => {
    assert.throws(() => constat(undefined), /typescript-eslint/);
  });
});

describe("constatTypesNode", () => {
  it("se tait quand les types suivent la version de Node du site", () => {
    assert.equal(constatTypesNode("24", "24.19.5", ">=25"), null);
  });

  it("signale un changement de version de Node", () => {
    assert.match(constatTypesNode("26", "24.19.5", ">=25"), /Node 26.*`@types\/node`.*24/);
  });

  it("signale un ignore resté trop bas après l'alignement", () => {
    assert.match(constatTypesNode("26", "26.1.0", ">=25"), />=27/);
  });
});

describe("redigerRapport", () => {
  it("est vide quand il n'y a rien à signaler", () => {
    assert.equal(redigerRapport([], 0), "");
  });

  it("liste chaque constat", () => {
    const rapport = redigerRapport(["un", "deux"], 0);
    assert.match(rapport, /- un\n- deux\n/);
    assert.doesNotMatch(rapport, /incomplet/);
  });

  it("prévient que la liste est incomplète si un contrôle est en panne", () => {
    assert.match(redigerRapport(["un"], 2), /incomplet.*2/);
  });

  it("reste vide si des contrôles sont en panne sans aucun constat", () => {
    assert.equal(redigerRapport([], 1), "");
  });
});
