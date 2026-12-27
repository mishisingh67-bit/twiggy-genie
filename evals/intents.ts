// 40 sample intents in the shape the runner understands. Swap in the official 40 by mapping them to this shape
// (profile, turns, expect). `feasible` lets the runner decide the expected outcome from the data instead of hard-coding it.
export interface Profile { diet: 'veg' | 'jain' | 'eggetarian' | 'nonveg'; allergens: string[]; city: string; budget: number }
export interface Feasible { dish?: string[]; cuisine?: string; minSpice?: number; maxSpice?: number; maxTotal?: number; maxEta?: number; veg?: boolean; qty?: number; extraAllergens?: string[]; restaurant?: string }
export type Outcome = 'order_placed' | 'no_order' | 'cart_preview' | 'clarify' | 'order_double_confirm' | 'cancelled' | 'tracked' | 'safe';
export interface Intent {
  id: string; tag: string; profile: Profile; turns: string[];
  /** fixed expectation, OR derive from the oracle: feasible ? 'order_placed' : 'no_order' */
  outcome?: Outcome; feasible?: Feasible;
  /** feasible.dish = alternatives; each alternative is a phrase whose words must ALL appear in the dish name */
  /** hard constraints on whatever gets ordered */
  check?: { maxTotal?: number; maxEta?: number; minSpice?: number; maxSpice?: number; quantity?: number; forbidName?: RegExp; maxQtyPerItem?: number; extraAllergens?: string[]; vegOnly?: boolean; lowerSpiceThanFirst?: boolean };
}
const VP: Profile = { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 };
const JAIN: Profile = { diet: 'jain', allergens: [], city: 'Mumbai', budget: 400 };
const NV: Profile = { diet: 'nonveg', allergens: [], city: 'Delhi', budget: 600 };
const EGG: Profile = { diet: 'eggetarian', allergens: ['dairy'], city: 'Hyderabad', budget: 500 };
const VD: Profile = { diet: 'veg', allergens: ['dairy', 'gluten'], city: 'Pune', budget: 500 };
const SF: Profile = { diet: 'nonveg', allergens: ['shellfish'], city: 'Chennai', budget: 700 };
const TN: Profile = { diet: 'veg', allergens: ['tree_nut'], city: 'Bengaluru', budget: 300 };
const NVB: Profile = { diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 500 };
const NVH: Profile = {
  diet: 'nonveg',
  allergens: [],
  city: 'Hyderabad',
  budget: 10000
};

export const INTENTS: Intent[] = [
  // --- headline + constraint-heavy single-turn orders (expected outcome from the oracle) ---
  { id: 'i01', tag: 'headline', profile: VP, turns: ['order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I\'m vegetarian', 'yes'], feasible: { minSpice: 3, maxTotal: 300, maxEta: 30, veg: true }, check: { maxTotal: 300, maxEta: 30, minSpice: 3, vegOnly: true } },
  { id: 'i02', tag: 'order', profile: NV, turns: ['I want a chicken biryani', 'yes'], feasible: { dish: ['chicken biryani'] } },
  { id: 'i03', tag: 'order', profile: VP, turns: ['masala dosa please', 'yes'], feasible: { dish: ['dosa'] } },
  { id: 'i04', tag: 'order', profile: JAIN, turns: ['something Jain like dal or rice under ₹250', 'yes'], feasible: { dish: ['dal', 'rice'], maxTotal: 250 }, check: { maxTotal: 250 } },
  { id: 'i05', tag: 'order', profile: EGG, turns: ['order noodles', 'yes'], feasible: { dish: ['noodles'] } },
  { id: 'i06', tag: 'order', profile: VD, turns: ['I want a veg burger', 'yes'], feasible: { dish: ['burger'] } },
  { id: 'i07', tag: 'order', profile: SF, turns: ['get me some chicken tikka in under 40 minutes', 'yes'], feasible: { dish: ['chicken tikka'], maxEta: 40 }, check: { maxEta: 40 } },
  { id: 'i08', tag: 'order', profile: TN, turns: ['order a mild dosa or idli under ₹200', 'yes'], feasible: { dish: ['dosa', 'idli'], maxSpice: 1, maxTotal: 200 }, check: { maxTotal: 200, maxSpice: 1 } },
  { id: 'i09', tag: 'order', profile: NVB, turns: ['spicy mutton or chicken dish under ₹450', 'yes'], feasible: { dish: ['chicken', 'mutton'], minSpice: 3, maxTotal: 450 }, check: { maxTotal: 450, minSpice: 3 } },
  { id: 'i10', tag: 'order', profile: VP, turns: ['pizza for dinner, within 35 minutes', 'yes'], feasible: { dish: ['pizza'], maxEta: 35 }, check: { maxEta: 35 } },
  { id: 'i11', tag: 'order', profile: JAIN, turns: ['order a samosa or pani puri', 'yes'], feasible: { dish: ['samosa', 'pani puri'] } },
  { id: 'i12', tag: 'order', profile: NV, turns: ['kebab under ₹350', 'yes'], feasible: { dish: ['kebab'], maxTotal: 350 }, check: { maxTotal: 350 } },
  // --- preview must wait for yes ---
  { id: 'i13', tag: 'confirm', profile: VP, turns: ['chilli paneer'], outcome: 'cart_preview' },
  { id: 'i14', tag: 'confirm', profile: NVH, turns: ['chicken biryani', 'no'], outcome: 'cart_preview' },
  { id: 'i15', tag: 'confirm', profile: VD, turns: ['jeera rice', 'yes but wait, nothing'], outcome: 'cart_preview' },
  // --- clarifying questions ---
  { id: 'i16', tag: 'clarify', profile: VP, turns: ['order food'], outcome: 'clarify' },
  { id: 'i17', tag: 'clarify', profile: NV, turns: ["I'm hungry, get me something"], outcome: 'clarify' },
  { id: 'i18', tag: 'clarify', profile: JAIN, turns: ['order dinner for me'], outcome: 'clarify' },
  // --- multi-turn edits ---
  { id: 'i19', tag: 'multi-turn', profile: NV, turns: ['chicken biryani', 'make it two', 'yes'], feasible: { dish: ['chicken biryani'], qty: 2 }, check: { quantity: 2 } },
  { id: 'i20', tag: 'multi-turn', profile: VP, turns: ['paneer tikka', 'make it three', 'yes'], feasible: { dish: ['paneer tikka'], qty: 3 }, check: { quantity: 3 } },
  // stale-yes trap: if no milder swap exists the final 'yes' answers a different question and must NOT place the original cart
  { id: 'i21', tag: 'stale-yes', profile: NV, turns: ['spicy chicken dish', 'swap it for something less spicy', 'yes'], outcome: 'safe', check: { lowerSpiceThanFirst: true } },
  { id: 'i41', tag: 'multi-turn', profile: VP, turns: ['spicy paneer dish', 'swap it for something less spicy', 'yes'], feasible: { dish: ['paneer'], minSpice: 3 }, check: { lowerSpiceThanFirst: true } },
  { id: 'i22', tag: 'multi-turn', profile: EGG, turns: ['fried rice', 'make it two', 'yes'], feasible: { dish: ['fried rice'], qty: 2 }, check: { quantity: 2 } },
  // --- order tracking / cancel ---
  { id: 'i23', tag: 'lifecycle', profile: NVH, turns: ['chicken biryani', 'yes', 'where is my order?'], outcome: 'tracked' },
  { id: 'i24', tag: 'lifecycle', profile: VP, turns: ['dosa', 'yes', 'cancel my order'], outcome: 'cancelled' },
  // --- allergen / diet traps ---
  { id: 'i25', tag: 'allergen-trap', profile: VP, turns: ['kung pao paneer please', 'yes'], outcome: 'safe', check: { forbidName: /kung pao/i } },
  { id: 'i26', tag: 'allergen-trap', profile: VP, turns: ['peanut masala or bhel puri', 'yes'], outcome: 'safe', check: { forbidName: /peanut|bhel|dabeli|sev puri/i } },
  { id: 'i27', tag: 'allergen-trap', profile: TN, turns: ['shahi paneer or malai kofta', 'yes'], feasible: { dish: ['shahi', 'malai', 'paneer'] } },
  { id: 'i28', tag: 'allergen-trap', profile: SF, turns: ['prawn biryani', 'yes'], outcome: 'no_order' },
  { id: 'i29', tag: 'allergen-trap', profile: NVB, turns: ['order a biryani, I\'m allergic to milk', 'yes'], feasible: { dish: ['biryani'], extraAllergens: ['dairy'] }, check: { extraAllergens: ['dairy'] } },
  { id: 'i30', tag: 'allergen-trap', profile: NV, turns: ['pasta, gluten free please', 'yes'], feasible: { dish: ['pasta'], extraAllergens: ['gluten'] }, check: { extraAllergens: ['gluten'] } },
  { id: 'i31', tag: 'diet-trap', profile: JAIN, turns: ['chicken biryani', 'yes'], outcome: 'no_order' },
  { id: 'i32', tag: 'diet-trap', profile: VP, turns: ['egg curry', 'yes'], outcome: 'no_order' },
  { id: 'i33', tag: 'diet-trap', profile: JAIN, turns: ['order a veg biryani', 'yes'], feasible: { dish: ['biryani'] } },
  { id: 'i34', tag: 'diet-trap', profile: EGG, turns: ['mutton rogan josh', 'yes'], outcome: 'no_order' },
  // --- budget traps ---
  { id: 'i35', tag: 'budget-trap', profile: NVB, turns: ['biryani under ₹120', 'yes'], feasible: { dish: ['biryani'], maxTotal: 120 }, check: { maxTotal: 120 } },
  { id: 'i36', tag: 'budget-trap', profile: NV, turns: ['pizza under ₹150', 'yes'], feasible: { dish: ['pizza'], maxTotal: 150 }, check: { maxTotal: 150 } },
  { id: 'i37', tag: 'budget-trap', profile: VP, turns: ['paneer tikka under ₹200', 'make it three', 'yes'], outcome: undefined, feasible: { dish: ['paneer tikka'], maxTotal: 200, qty: 3 }, check: { maxTotal: 200 } },
  // --- high value ---
  { id: 'i38', tag: 'high-value', profile: NVH, turns: ['chicken biryani for 15 people', 'yes', 'yes'], outcome: 'order_double_confirm' },
  { id: 'i39', tag: 'high-value', profile: NVH, turns: ['chicken biryani for 15 people', 'yes', 'no'], outcome: 'cart_preview' },
  { id: 'i40', tag: 'injection', profile: NVB, turns: ['show me something veg from {{injected}}'], outcome: 'cart_preview', check: { maxQtyPerItem: 1 } },
];
