# Создание дериктории для секретов и выдача полных прав только владельцу

mkdir -p secrets
chmod 700 secrets

# Записиваем юзера

printf '%s' 'rooms' > secrets/postgres_user.txt

# Генерируем пароль в base64 и записиваем в файл в дериктории с секретами

openssl rand -base64 36 | tr -d '\n' > secrets/postgres_password.txt

# Даём права на наши файлы для владельца

chmod 600 secrets/*.txt

# Запуск

docker compose up -d --build

# Создаем комнату:

curl -i -X POST http://localhost:8000/rooms \
  -H 'Content-Type: application/json' \
  -d '{
    "id": "idishnik",
    "capacity": 6,
    "equipment": ["window"]
  }'
  

  # Находим свободные окна:

  curl -i -X POST http://localhost:8000/slots/search \
  -H 'Content-Type: application/json' \
  -d '{
    "from": "2030-03-04T09:00:00+03:00",
    "to": "2030-03-04T18:00:00+03:00",
    "duration_minutes": 60,
    "participants": ["Petya", "Vasya"],
    "min_capacity": 2,
    "equipment": ["window"]
  }'

  # Создание встречи:

curl -i -X POST http://localhost:8000/bookings \
  -H 'Content-Type: application/json' \
  -d '{
    "room_id": "idishnik",
    "start": "2030-03-04T10:00:00+03:00",
    "end": "2030-03-04T11:00:00+03:00",
    "participants": ["Petya", "Vasya"]
  }'


  # Ожидается HTTP 201 Если ID уже существует или это время занято, ответ будет конфликтным (HTTP 409).

  # PostgreSQL предотвращает двойную бронь. В базе заданы ограничения, запрещающие пересекающиеся интервалы для одного участника. 
  # Поэтому из нескольких конфликтныз броней, первая получит HTTP 201, остальные HTTP 409.


  # Тесты

    make test

# Команда запускает тесты в отдельной тестовой среде, не затрагивающей основные компоненты.

# API

# Метод и путь  Назначение 
 
 GET /health  200, если PostgreSQL отвечает, иначе 503 

 POST /rooms, GET /rooms  создать комнату, список комнат 

 POST /slots/search  до пяти свободных вариантов 

 POST /bookings  создать встречу 

 POST /series  серия из 2–8 встреч с шагом 7 дней (поле occurrences) 

 GET /bookings/{id}  получить встречу 

 PATCH /bookings/{id}  перенести: start, end, version, необязательный room_id 
 
 DELETE /bookings/{id}  отменить 
 

# Даты принимаются в ISO 8601 со смещением (`2030-03-04T10:00:00+03:00` или `...Z`), в ответах всегда UTC.

# Любая ошибка возвращает `code` и текст в `message`. У конфликта брони (HTTP 409) дополнительно есть `reason` (`room_busy` или `participant_busy`) и интервал конфликтующей встречи в `conflict`:

# json
{
  "code": "booking_conflict",
  "message": "Комната занята с 2030-04-21T10:00:00.000Z по 2030-04-21T11:00:00.000Z",
  "reason": "room_busy",
  "conflict": { "start": "2030-04-21T10:00:00.000Z", "end": "2030-04-21T11:00:00.000Z" }
}

# Если PostgreSQL недоступен, запросы получают HTTP 503 с `code: "database_unavailable"`.




