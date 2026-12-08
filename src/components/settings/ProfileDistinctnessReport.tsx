import { useTranslation } from "react-i18next";
import type { ProfileDistinctnessDiagnostic } from "../../types/speakerCalibration";

export function ProfileDistinctnessReport({ data }: { data: ProfileDistinctnessDiagnostic }) {
  const { t } = useTranslation();
  const label = (key: string) => t(`people.profileDistinctness.${key}`);
  const value = (number: number | null) =>
    number == null ? label("unavailable") : number.toFixed(3);
  const names = new Map(
    data.profiles.map((profile) => [profile.id, `${profile.name} (${profile.id})`])
  );
  const person = (id: number) => {
    return names.get(id) ?? String(id);
  };
  const sources = [
    "explicit_correction",
    "approved_recommendation",
    "unconfirmed_machine_claim",
    "approved_exemplar",
    "unknown",
  ];
  return (
    <details className="mt-2">
      <summary className="cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus">
        {label("title")}
      </summary>
      <div className="mt-2 space-y-3">
        <p>{label("notice")}</p>
        <p className="break-words">
          {data.model.id} · {data.model.dimension} {label("dimensions")} · v{data.model.version}
        </p>
        <section className="space-y-1">
          <h3 className="font-medium">{label("matrix")}</h3>
          <p>{label("matrixScope")}</p>
          <p className="tabular-nums">
            {t("people.profileDistinctness.distribution", {
              count: data.matrix.distribution.count,
              min: value(data.matrix.distribution.min),
              median: value(data.matrix.distribution.median),
              max: value(data.matrix.distribution.max),
              mad: value(data.matrix.distribution.mad),
              threshold: value(data.matrix.collapseThreshold),
            })}
          </p>
          <p>{data.matrix.collapseRule}</p>
          <ul className="list-disc ps-5">
            {data.profiles
              .filter((profile) => profile.status === "not_comparable")
              .map((profile) => (
                <li key={profile.id}>
                  {person(profile.id)}: {label("notComparable")} ({profile.reason};{" "}
                  {profile.dimension} {label("dimensions")})
                </li>
              ))}
          </ul>
          {data.matrix.pairs.length ? (
            <div
              className="max-h-64 overflow-auto"
              tabIndex={0}
              role="region"
              aria-label={label("matrix")}
            >
              <table className="w-full text-start tabular-nums">
                <caption className="sr-only">{label("matrix")}</caption>
                <thead>
                  <tr>
                    {["profile", "otherProfile", "cosine", "flag"].map((key) => (
                      <th key={key} scope="col" className="pe-3 text-start">
                        {label(key)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {data.matrix.pairs.map((pair) => (
                    <tr key={`${pair.left}:${pair.right}`}>
                      <td className="pe-3">{person(pair.left)}</td>
                      <td className="pe-3">{person(pair.right)}</td>
                      <td className="pe-3">{value(pair.cosine)}</td>
                      <td>
                        {pair.cosine == null
                          ? label("notComparable")
                          : pair.collapsed
                            ? label("collapsed")
                            : label("unflagged")}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p>{label("noPairs")}</p>
          )}
        </section>
        <section className="space-y-1">
          <h3 className="font-medium">{label("agreement")}</h3>
          <p>{label("agreementScope")}</p>
          {!data.agreement.length && <p>{label("noExemplars")}</p>}
          <ul className="space-y-2">
            {data.agreement.map((item) => (
              <li key={item.id}>
                <p className="font-medium">{item.name ? `${item.name} (${item.id})` : item.id}</p>
                <p>
                  {t("people.profileDistinctness.agreementCounts", {
                    count: item.exemplars,
                    comparable: item.comparable,
                    pairs: item.pairs,
                  })}
                </p>
                {item.status === "measured" ? (
                  <p className="tabular-nums">
                    {t("people.profileDistinctness.agreementScores", {
                      mean: value(item.mean),
                      median: value(item.median),
                      min: value(item.minPair?.cosine ?? null),
                      left: item.minPair?.left,
                      right: item.minPair?.right,
                    })}
                  </p>
                ) : (
                  <p>{label("insufficient")}</p>
                )}
                {item.notComparable.map((sample) => (
                  <p key={sample.id}>
                    {sample.id}: {label("notComparable")} ({sample.reason})
                  </p>
                ))}
              </li>
            ))}
          </ul>
        </section>
        <section className="space-y-1">
          <h3 className="font-medium">{label("provenance")}</h3>
          <p>{label("censusScope")}</p>
          <div
            className="max-h-64 overflow-auto"
            tabIndex={0}
            role="region"
            aria-label={label("provenance")}
          >
            <table className="w-full text-start tabular-nums">
              <caption className="sr-only">{label("provenance")}</caption>
              <thead>
                <tr>
                  {["profile", ...sources, "total"].map((key) => (
                    <th key={key} scope="col" className="pe-3 text-start">
                      {label(key)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {[
                  {
                    name: label("overall"),
                    total: data.provenance.total,
                    counts: data.provenance.counts,
                  },
                  ...data.provenance.people,
                ].map((item, i) => (
                  <tr key={i}>
                    <th scope="row" className="pe-3 text-start font-normal">
                      {item.name}
                    </th>
                    {sources.map((source) => (
                      <td key={source} className="pe-3">
                        {item.counts[source]}
                      </td>
                    ))}
                    <td>{item.total}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </details>
  );
}
