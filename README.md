# InnoBridge

InnoBridge is a student innovation platform that connects students, ideas, teams, and mentors.

## Project structure

- `backend` — Node.js, Express, and MongoDB API
- `frontend` — React + Vite student and mentor workspaces
- `ml` — machine-learning recommendation service (run separately when available)

See [frontend/README.md](frontend/README.md) for local setup and the available workflows.

## Team requests, privacy, and shared files

- Students can request to join public or same-college projects from Discover. A team is created for the project if one does not exist yet.
- The project owner reviews requests in the Teams workspace and accepts or rejects them.
- Privacy values are `public`, `college`, and `private`. College visibility compares the college value saved on student registration records.
- Full project details and team files are served only to the project owner, accepted team members, and mentors who have an accepted guidance request for that exact idea.
- Direct team-member addition is disabled. Membership is created only after the owner accepts a student's join request.
- Mentors can review full reports and owner-uploaded files only for ideas whose guidance requests they accepted. Feedback is validated against that accepted request.
- Team owners can upload allowed documents, presentations, spreadsheets, images, text/CSV, and ZIP files up to 20 MB. Files are stored under `backend/uploads`; MongoDB stores their metadata.
- Back up `backend/uploads` along with the MongoDB database. Do not commit uploaded files or `.env` secrets.

## Random Forest recommendation service

The `ml` folder contains a Python FastAPI service using scikit-learn's `RandomForestClassifier` for all three recommendation types:

- Student → Student
- Student → Mentor
- Idea → Student

### Run on Windows

1. Keep MongoDB running and make sure the `innobridge` database is available.
2. Open a terminal in `ml` and create a virtual environment:
   ```powershell
   py -m venv .venv
   .venv\Scripts\Activate.ps1
   python -m pip install --upgrade pip
   pip install -r requirements.txt
   ```
3. Copy `.env.example` to `.env` if you need to change the MongoDB connection or port. The default connects to `mongodb://127.0.0.1:27017`, database `innobridge`.
4. Start the ML service:
   ```powershell
   uvicorn main:app --host 127.0.0.1 --port 8000 --reload
   ```
5. Verify `http://127.0.0.1:8000/` and `http://127.0.0.1:8000/health/model`.
6. In a separate terminal, start the Node backend (`node server.js`) and frontend (`npm run dev` in `frontend`).

- The chat workspace provides team-only student conversations and one-to-one guidance conversations after a mentor accepts a guidance request. Messages and requests include timestamps.
- Refresh actions reload the corresponding workspace data and display an error if one of the API requests fails.

The current database schema does not include labelled historical match outcomes. To make the prototype runnable, the service trains Random Forest models on generated synthetic examples with heuristic labels. The displayed model accuracy is **synthetic test accuracy only** and must not be presented as real-world performance. For a meaningful evaluation, collect labelled outcomes (for example, accepted collaborations or completed teams) and train/test on those outcomes.
