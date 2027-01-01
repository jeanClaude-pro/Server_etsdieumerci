// Texts shown by the operating system (lock screen, notification shade).
//
// Deliberately generic: no customer, amount, product or person names ever
// leave the server in a push message. The details are shown only inside the
// authenticated application, from the notification centre.

const ATTENTION = {
  fr: "Une nouvelle demande nécessite votre attention.",
  en: "A new request needs your attention.",
};
const INFO = {
  fr: "Ouvrez l'application pour voir le détail.",
  en: "Open the app to see the details.",
};

const TITLES = {
  "approval.requested": { fr: "Modification à approuver", en: "Change awaiting approval" },
  "sale.edit_requested": { fr: "Demande de modification de vente", en: "Sale modification request" },
  "sale.edit_approved": { fr: "Modification de vente approuvée", en: "Sale modification approved" },
  "sale.edit_rejected": { fr: "Modification de vente rejetée", en: "Sale modification rejected" },
  "sale.voided": { fr: "Vente annulée", en: "Sale voided" },
  "sale.deleted": { fr: "Vente supprimée", en: "Sale deleted" },
  "sale.corrected": { fr: "Vente corrigée", en: "Sale corrected" },
  "expense.approval_requested": { fr: "Sortie de caisse à approuver", en: "Cash-out awaiting approval" },
  "expense.recorded": { fr: "Nouvelle sortie de caisse", en: "New cash-out" },
  "expense.updated": { fr: "Sortie de caisse modifiée", en: "Cash-out modified" },
  "expense.rejected": { fr: "Sortie de caisse rejetée", en: "Cash-out rejected" },
  "expense.deleted": { fr: "Sortie de caisse supprimée", en: "Cash-out deleted" },
  "cash.entry_corrected": { fr: "Entrée de caisse corrigée", en: "Cash-in corrected" },
  "cash.entry_deleted": { fr: "Entrée de caisse supprimée", en: "Cash-in deleted" },
  "cash.entry_restored": { fr: "Entrée de caisse restaurée", en: "Cash-in restored" },
  "cash.closing_submitted": { fr: "Clôture de caisse soumise", en: "Cash closing submitted" },
  "cash.closing_review_required": { fr: "Clôture de caisse à revoir", en: "Cash closing needs review" },
  "cash.withdrawn": { fr: "Caisse non reportée : le jour suivant commence à zéro", en: "Cash not carried over: the next day starts at zero" },
  "cash.carried_forward": { fr: "Caisse reportée", en: "Cash carried forward" },
  "debt.creditor_created": { fr: "Nouveau créancier", en: "New creditor" },
  "debt.recorded": { fr: "Nouvelle dette enregistrée", en: "New debt recorded" },
  "debt.repayment_applied": { fr: "Remboursement de dette appliqué", en: "Debt repayment applied" },
  "debt.creditor_archived": { fr: "Créancier archivé", en: "Creditor archived" },
  "inventory.out_of_stock": { fr: "Article en rupture de stock", en: "Product out of stock" },
  "inventory.stock_adjusted": { fr: "Correction de stock", en: "Stock correction" },
  "stock.transfer_requested": { fr: "Transfert de stock à approuver", en: "Stock transfer awaiting approval" },
  "inventory.product_deactivated": { fr: "Article désactivé", en: "Product deactivated" },
  "inventory.product_reactivated": { fr: "Article réactivé", en: "Product reactivated" },
  "verification.invalid_receipt": { fr: "Reçu invalide présenté", en: "Invalid receipt presented" },
  "verification.manual_override": { fr: "Contrôle de reçus forcé", en: "Receipt control overridden" },
  "user.created": { fr: "Nouveau compte utilisateur", en: "New user account" },
  "user.role_changed": { fr: "Rôle d'utilisateur modifié", en: "User role changed" },
  "user.password_reset": { fr: "Mot de passe réinitialisé", en: "User password reset" },
  "user.deactivated": { fr: "Compte utilisateur désactivé", en: "User account deactivated" },
  "user.reactivated": { fr: "Compte utilisateur réactivé", en: "User account reactivated" },
  "user.deleted": { fr: "Compte utilisateur supprimé", en: "User account deleted" },
  "config.exchange_rate_changed": { fr: "Taux de change modifié", en: "Exchange rate changed" },
  "config.receipt_settings_changed": { fr: "Paramètres des reçus modifiés", en: "Receipt settings changed" },
};

const GROUP_TITLES = {
  fr: (count) => (count > 1 ? `${count} notifications non lues` : "1 notification non lue"),
  en: (count) => (count > 1 ? `${count} unread notifications` : "1 unread notification"),
};

function language(value) {
  return value === "en" ? "en" : "fr";
}

/** Title and body for one event, in the device's language. */
function pushTextFor(type, priority, lang) {
  const key = language(lang);
  const title = TITLES[type]?.[key] || (key === "en" ? "ETS. DIEU MERCI" : "ETS. DIEU MERCI");
  return { title, body: priority === "high" ? ATTENTION[key] : INFO[key] };
}

/** Title for a grouped (collapsed) notification of normal priority. */
function groupedTitle(unread, lang) {
  return GROUP_TITLES[language(lang)](Math.max(1, Number(unread) || 1));
}

module.exports = { TITLES, groupedTitle, pushTextFor };
