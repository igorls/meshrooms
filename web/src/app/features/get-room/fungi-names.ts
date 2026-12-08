/**
 * Names for a room made in one step from the site's "Get a room", and for the person making it when this browser has
 * no name for them yet. Both are fungi, like the product's name: a room takes a common name, a person a one-word one,
 * and either can be changed from the room's welcome banner.
 */

type NameLang = 'en' | 'pt-BR';

const ROOM_NAMES: Readonly<Record<NameLang, readonly string[]>> = {
  en: [
    'Turkey Tail',
    'Chanterelle',
    'Lion’s Mane',
    'Hen of the Woods',
    'Chicken of the Woods',
    'Oyster',
    'Black Trumpet',
    'King Trumpet',
    'Wood Ear',
    'Honey Fungus',
    'Velvet Shank',
    'Parasol',
    'Shaggy Ink Cap',
    'Amethyst Deceiver',
    'Scarlet Elf Cup',
    'Coral Fungus',
    'Earthstar',
    'Bird’s Nest',
    'Beefsteak Fungus',
    'Golden Oyster',
    'Pink Oyster',
    'Wood Blewit',
    'Giant Puffball',
    'Hedgehog Mushroom',
    'Cauliflower Fungus',
    'Witch’s Butter',
    'Jelly Tooth',
    'Lobster Mushroom',
  ],
  'pt-BR': [
    'Cauda-de-peru',
    'Cantarelo',
    'Juba-de-leão',
    'Cogumelo-ostra',
    'Orelha-de-pau',
    'Trombeta-negra',
    'Cogumelo-do-sol',
    'Pé-azul',
    'Coral',
    'Estrela-da-terra',
    'Ninho-de-pássaro',
    'Língua-de-boi',
    'Ostra-dourada',
    'Ostra-rosa',
    'Bufa-de-lobo',
    'Ouriço',
    'Cogumelo-lagosta',
    'Taça-escarlate',
    'Parasol',
    'Shimeji',
    'Champignon',
    'Porcini',
    'Maitake',
    'Enoki',
  ],
};

const PERSON_NAMES: Readonly<Record<NameLang, readonly string[]>> = {
  en: [
    'Morel',
    'Enoki',
    'Shiitake',
    'Porcini',
    'Maitake',
    'Reishi',
    'Chaga',
    'Truffle',
    'Bolete',
    'Russula',
    'Blewit',
    'Puffball',
    'Inkcap',
    'Cep',
    'Shimeji',
    'Nameko',
    'Matsutake',
    'Milkcap',
    'Waxcap',
    'Sulphur',
  ],
  'pt-BR': [
    'Morchella',
    'Enoki',
    'Shiitake',
    'Porcini',
    'Maitake',
    'Reishi',
    'Chaga',
    'Trufa',
    'Boleto',
    'Russula',
    'Nameko',
    'Matsutake',
    'Shimeji',
    'Pleuroto',
    'Amanita',
    'Agárico',
  ],
};

function langOf(lang: string): NameLang {
  return lang.toLowerCase().startsWith('pt') ? 'pt-BR' : 'en';
}

function pick(list: readonly string[], random: () => number, avoid?: string): string {
  const choices = avoid ? list.filter(name => name !== avoid) : list;
  const index = Math.min(choices.length - 1, Math.floor(random() * choices.length));
  return choices[Math.max(0, index)];
}

/** A room name, in the page's language. Passing the name on screen gets a different one, for a reroll. */
export function fungusRoomName(lang: string, random: () => number = Math.random, avoid?: string): string {
  return pick(ROOM_NAMES[langOf(lang)], random, avoid);
}

/** A one-word name for the person, until they give their own. */
export function fungusPersonName(lang: string, random: () => number = Math.random): string {
  return pick(PERSON_NAMES[langOf(lang)], random);
}

/** Every name either list can give, so a test (or the banner) can tell a generated name from a chosen one. */
export function isFungusName(name: string): boolean {
  const all = [...Object.values(ROOM_NAMES), ...Object.values(PERSON_NAMES)].flat();
  return all.includes(name.trim());
}
