export function RecommendationNotices({ notices }) {
  if (!notices?.length) return null;
  return <ul className="recommendation-notices" aria-label="추천 안내">
    {notices.map(({ heading, detail }, index) => <li key={index}>
      <strong>{heading}</strong>
      <p>{detail}</p>
    </li>)}
  </ul>;
}
