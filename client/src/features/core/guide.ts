type Section = { id: string; title: string; entries: readonly (readonly [string,string])[] };
export const moduleGuide: Section[] = [];
export function replaceGuide(sections: readonly Section[]) {
  moduleGuide.splice(0, moduleGuide.length, ...sections);
}
