/**
 * The six workspace colours, in the order of jupyterlab_colourful_tab_extension.
 * style/base.css gives each its value through its `jp-mod-<colour>` class.
 */
export const COLOURS = [
  'rose',
  'peach',
  'lemon',
  'mint',
  'sky',
  'lavender'
] as const;

export type Colour = (typeof COLOURS)[number];

/** The palette colour after `last`; sky when none was given yet; the following colour when it equals `avoid`. */
export function nextColour(
  last: Colour | null,
  avoid: Colour | null = null
): Colour {
  const colour =
    last === null ? 'sky' : COLOURS[(COLOURS.indexOf(last) + 1) % 6];
  return colour === avoid ? COLOURS[(COLOURS.indexOf(colour) + 1) % 6] : colour;
}

/**
 * Give each workspace without a stored colour the colour after the last one
 * given, in the card order of `sections`, never the colour of the card before
 * it. A stored colour never
 * changes, so deleting a workspace does not move the colours of the others.
 *
 * `last` is the colour given most recently, which the records file keeps for
 * every window. `given` holds the new colours to store.
 */
export function assignColours(
  sections: { id: string; colour?: Colour | null }[],
  last: Colour | null
): {
  colours: { [id: string]: Colour };
  given: { [id: string]: Colour };
  last: Colour | null;
} {
  const colours: { [id: string]: Colour } = {};
  const given: { [id: string]: Colour } = {};
  let previous: Colour | null = null;
  for (const section of sections) {
    const colour = section.colour ?? null;
    if (colour) {
      colours[section.id] = colour;
    } else {
      const assigned = nextColour(last, previous);
      last = assigned;
      colours[section.id] = given[section.id] = assigned;
    }
    previous = colours[section.id];
  }
  return { colours, given, last };
}
