/** Скелет календаря: показывается сразу при переходе между месяцами, пока сервер собирает посты. */
export default function CalendarLoading() {
  return (
    <div aria-busy="true" aria-label="Загрузка календаря">
      <div className="skel" style={{ width: 220, height: 28, marginBottom: 18 }} />
      <div className="skel" style={{ width: 420, height: 28, marginBottom: 12 }} />
      <div className="cal">
        {Array.from({ length: 42 }, (_, i) => (
          <div key={i} className="cal-day" style={{ minHeight: 104 }} />
        ))}
      </div>
    </div>
  );
}
