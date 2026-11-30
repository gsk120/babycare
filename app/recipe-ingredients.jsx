export function RecipeIngredients({ ingredients }) {
  return <ul className="detail-list">
    {ingredients.map(({ name, quantity, unit, amountText }) => <li key={name}>
      <span>{name}</span><strong>{amountText ?? `${quantity}${unit}`}</strong>
    </li>)}
  </ul>;
}
