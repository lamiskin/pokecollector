"""Build the bundled evolution-line family data from pinned PokeAPI CSV files.

Source: https://github.com/PokeAPI/pokeapi at commit
acf7a9d3a061c6865648e8dc6ce970ae664962fc (BSD 3-Clause; see
backend/data/POKEAPI_LICENSE.md). The required CSVs are pokemon_species.csv,
types.csv, pokemon_types.csv and pokemon_species_names.csv under data/v2/csv/.
"""
import argparse
import collections
import csv
import json
from pathlib import Path

TYPE_TO_SECTION = {
    "grass": "grass", "bug": "grass",
    "fire": "fire",
    "water": "water", "ice": "water",
    "electric": "lightning",
    "psychic": "psychic", "ghost": "psychic", "fairy": "psychic",
    "fighting": "fighting", "rock": "fighting", "ground": "fighting",
    "dark": "darkness", "poison": "darkness",
    "steel": "metal",
    "dragon": "dragon",
    "normal": "colorless", "flying": "colorless",
}
# Species whose regional form is a separate line rather than optional members
# of the base family.
ONLY_REGIONS = {
    862: "galar", 863: "galar", 864: "galar", 865: "galar", 866: "galar",
    867: "galar", 902: "hisui", 903: "hisui", 904: "hisui", 980: "paldea",
}


def _regional_forms(pokedex_forms_path: Path) -> dict[str, dict[int, int]]:
    source = pokedex_forms_path.read_text(encoding="utf-8")
    namespace = {}
    exec(
        source[source.index("_REGIONAL_FORMS = {"):source.index("_FAMILY_LABELS")],
        namespace,
    )
    regional = {family: {dex_id: image_id for dex_id, image_id in rows}
                for family, rows in namespace["_REGIONAL_FORMS"].items()}
    # Upstream pokedex_forms.py lists Hisuian Sliggoo/Goodra under 704/705;
    # the species numbers are 705/706. Keep this generator matched to the data.
    regional["hisui"].pop(704, None)
    regional["hisui"][705] = 10241
    regional["hisui"][706] = 10242
    return regional


def build_evolution_lines(csv_dir: Path, pokedex_path: Path, pokedex_forms_path: Path) -> list[dict]:
    pokedex_rows = json.loads(pokedex_path.read_text(encoding="utf-8"))
    by_dex = {int(row["dex_id"]): row for row in pokedex_rows}
    parents = {
        int(row["id"]): int(row["evolves_from_species_id"])
        for row in csv.DictReader((csv_dir / "pokemon_species.csv").open(encoding="utf-8"))
        if row["evolves_from_species_id"]
    }
    type_names = {row["id"]: row["identifier"]
                  for row in csv.DictReader((csv_dir / "types.csv").open(encoding="utf-8"))}
    primary_types = {
        int(row["pokemon_id"]): type_names[row["type_id"]]
        for row in csv.DictReader((csv_dir / "pokemon_types.csv").open(encoding="utf-8"))
        if row["slot"] == "1"
    }
    regional = _regional_forms(pokedex_forms_path)

    def root(dex_id: int) -> int:
        return root(parents[dex_id]) if dex_id in parents else dex_id

    children = collections.defaultdict(list)
    for child, parent in parents.items():
        children[parent].append(child)

    def key(dex_id: int, family: str) -> str:
        if family == "base" or ONLY_REGIONS.get(dex_id) == family:
            return str(dex_id)
        return f"{dex_id}:{family}"

    def members(dex_ids, family):
        ids = set(dex_ids)
        return [
            [key(dex_id, family), key(parents[dex_id], family) if parents.get(dex_id) in ids else None]
            for dex_id in dex_ids
        ]

    lines = []
    for base in sorted({root(dex_id) for dex_id in by_dex}):
        family_dex = []
        queue = [base]
        while queue:
            dex_id = queue.pop(0)
            family_dex.append(dex_id)
            queue.extend(sorted(children[dex_id]))
        own_regions = [family for family in regional if base in regional[family]]
        base_members = [dex_id for dex_id in family_dex if ONLY_REGIONS.get(dex_id) not in own_regions]
        lines.append({
            "id": str(base),
            "section": TYPE_TO_SECTION[by_dex[base]["types"][0]],
            "members": members(base_members, "base"),
            "optional": [
                key(dex_id, family)
                for family in regional
                if family not in own_regions
                for dex_id in family_dex
                if dex_id in regional[family]
            ],
        })
        for family in own_regions:
            split = [dex_id for dex_id in family_dex
                     if dex_id in regional[family] or ONLY_REGIONS.get(dex_id) == family]
            lines.append({
                "id": f"{base}:{family}",
                "section": TYPE_TO_SECTION[primary_types[regional[family][base]]],
                "members": members(split, family),
                "optional": [],
            })
    return lines


def build_japanese_names(csv_dir: Path, pokedex_path: Path) -> dict[str, str]:
    pokedex_rows = json.loads(pokedex_path.read_text(encoding="utf-8"))
    wanted = {str(int(row["dex_id"])) for row in pokedex_rows}
    names = {
        row["pokemon_species_id"]: row["name"]
        for row in csv.DictReader((csv_dir / "pokemon_species_names.csv").open(encoding="utf-8"))
        if row["local_language_id"] == "11" and row["pokemon_species_id"] in wanted
    }
    missing = sorted(wanted - set(names), key=int)
    if missing:
        raise ValueError(f"Missing Japanese species names: {missing[:10]}")
    return {key: names[key] for key in sorted(names, key=int)}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--csv-dir", required=True, type=Path,
                        help="PokeAPI data/v2/csv directory at the pinned commit")
    parser.add_argument("--pokedex", required=True, type=Path,
                        help="Path to backend/data/pokedex.json")
    parser.add_argument("--pokedex-forms", required=True, type=Path,
                        help="Path to backend/services/pokedex_forms.py")
    parser.add_argument("--out", required=True, type=Path,
                        help="Output path for evolution_lines.json")
    parser.add_argument("--ja-out", type=Path, default=None,
                        help="Output path for species_names_ja.json")
    args = parser.parse_args()

    lines = build_evolution_lines(args.csv_dir, args.pokedex, args.pokedex_forms)
    from services.card_sections import validate_evolution_lines
    validate_evolution_lines(lines)
    args.out.write_text(
        "[\n" + ",\n".join(json.dumps(line, separators=(",", ":")) for line in lines) + "\n]\n",
        encoding="utf-8",
    )
    if args.ja_out is not None:
        names = build_japanese_names(args.csv_dir, args.pokedex)
        args.ja_out.write_text(
            json.dumps(names, ensure_ascii=False, separators=(",", ":")) + "\n",
            encoding="utf-8",
        )
    sizes = collections.Counter(len(line["members"]) for line in lines)
    print(f"lines {len(lines)} sizes {dict(sorted(sizes.items()))} "
          f"optional {sum(bool(line['optional']) for line in lines)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
