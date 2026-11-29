// Marketplace-specific labels shown on project pages. Keep these as page text, not task selectors,
// so a send step can recognize closed projects even when the site's markup changes.
export const BID_TARGET_MARKERS = {
  "freelancehunt.com": {
    statusLabels: ["status", "project status", "статус", "статус проекта", "стан", "стан проєкту"],
    openStatuses: ["Open for proposals", "Receiving proposals", "Прием ставок", "Приём ставок", "Приймання ставок", "Приймання пропозицій"],
    closedMarkers: ["Terms approval", "In progress", "Closed", "Завершен", "Завершён", "Завершено", "Выбор исполнителя завершён", "Выбор исполнителя завершен", "Вибір виконавця завершено"],
    removedMarkers: ["404 Not Found", "Project not found", "Page not found", "Проект не найден", "Страница не найдена"],
  },
  "freelancer.com": {
    statusLabels: ["status", "project status", "статус", "статус проекта", "стан", "стан проєкту"],
    openStatuses: ["Open", "Accepting bids", "Accepting proposals", "Прием ставок", "Приём ставок", "Приймання ставок"],
    closedMarkers: ["This project is no longer accepting bids", "Bidding is closed", "Bids are closed", "Closed", "Awarded", "In progress", "Завершен", "Завершён", "Завершено", "Виконавця обрано"],
    removedMarkers: ["404 Not Found", "Project not found", "Page not found", "This project was not found", "Проект не найден", "Страница не найдена"],
  },
};
