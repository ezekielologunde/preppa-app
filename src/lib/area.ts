/** The store's `location` before the user has picked an area. It is a prompt for the
 *  location pill, not a place name, so copy that names the area must not interpolate it. */
export const NO_AREA = 'Choose your area';

/** "near <area>" once an area is chosen, otherwise "near you". */
export function nearArea(location: string | null | undefined): string {
  const area = location?.trim();
  return area && area !== NO_AREA ? `near ${area}` : 'near you';
}
