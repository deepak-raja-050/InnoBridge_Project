"""Random Forest recommendation service for InnoBridge.

If labelled match outcomes are available in MongoDB, they can be used in a future
training-data extension. This starter trains on documented synthetic examples
built from domain heuristics so the prototype can run before real outcomes exist.
Synthetic evaluation is not evidence of real-world recommendation quality.
"""
from __future__ import annotations

import os
import re
import random
from typing import Any

import numpy as np
from fastapi import FastAPI, HTTPException
from pymongo import MongoClient
from bson import ObjectId
from sklearn.ensemble import RandomForestClassifier
from sklearn.model_selection import train_test_split
from sklearn.metrics import accuracy_score

APP_NAME = "InnoBridge Random Forest Recommendation Service"
MONGO_URI = os.getenv("MONGODB_URI", "mongodb://127.0.0.1:27017")
MONGO_DB = os.getenv("MONGODB_DB", "innobridge")
SEED = 42

app = FastAPI(title=APP_NAME, version="1.0.0")
client: MongoClient | None = None
db = None
models: dict[str, RandomForestClassifier] = {}
model_metrics: dict[str, dict[str, float | int | str]] = {}

STOP_WORDS = {
    "and", "or", "the", "for", "with", "from", "into", "using", "use", "based",
    "system", "project", "application", "app", "platform", "management", "student",
    "students", "need", "needs", "build", "create", "make", "new", "this", "that",
}


def as_text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, list):
        return " ".join(as_text(item) for item in value)
    return str(value)


def tokens(value: Any) -> set[str]:
    text = as_text(value).lower()
    parts = re.findall(r"[a-z][a-z0-9+#.-]{1,}", text)
    return {p.strip(".-") for p in parts if p not in STOP_WORDS and len(p.strip(".-")) > 1}


def overlap(left: Any, right: Any) -> float:
    a, b = tokens(left), tokens(right)
    if not a or not b:
        return 0.0
    return len(a & b) / len(a | b)


def contains_overlap(left: Any, right: Any) -> float:
    a, b = tokens(left), tokens(right)
    if not a or not b:
        return 0.0
    return len(a & b) / max(1, len(a))


def student_skills(student: dict) -> str:
    return as_text(student.get("skills", ""))


def idea_skills(idea: dict) -> str:
    return " ".join([
        as_text(idea.get("requiredSkills", "")),
        as_text(idea.get("technologyStack", "")),
        as_text(idea.get("category", "")),
    ])


def heuristic_label(features: list[float], threshold: float = 0.30) -> int:
    # Used only to create starter synthetic labels; do not treat as observed outcomes.
    weighted = sum(w * x for w, x in zip([0.42, 0.23, 0.15, 0.10, 0.10], features))
    return int(weighted >= threshold)


def train_model(kind: str, feature_count: int) -> RandomForestClassifier:
    rng = np.random.default_rng(SEED + feature_count)
    X = rng.random((1800, feature_count))
    # Add modest noise so the synthetic target is not perfectly separable.
    weights = np.array(([0.42, 0.23, 0.15, 0.10, 0.10] if feature_count == 5 else [0.45, 0.25, 0.15, 0.10, 0.05])[:feature_count])
    scores = X @ weights
    noise = rng.normal(0, 0.045, len(scores))
    y = ((scores + noise) >= (0.30 if kind != "mentor" else 0.28)).astype(int)
    X_train, X_test, y_train, y_test = train_test_split(
        X, y, test_size=0.2, random_state=SEED, stratify=y
    )
    model = RandomForestClassifier(
        n_estimators=180, max_depth=9, min_samples_leaf=3,
        class_weight="balanced", random_state=SEED, n_jobs=-1
    )
    model.fit(X_train, y_train)
    predicted = model.predict(X_test)
    model_metrics[kind] = {
        "training_examples": int(len(X_train)),
        "test_examples": int(len(X_test)),
        "synthetic_test_accuracy": round(float(accuracy_score(y_test, predicted)), 3),
        "evaluation_note": "Synthetic heuristic labels; not real-world accuracy",
    }
    return model


@app.on_event("startup")
def startup() -> None:
    global client, db
    client = MongoClient(MONGO_URI, serverSelectionTimeoutMS=4000)
    try:
        client.admin.command("ping")
        db = client[MONGO_DB]
        print(f"MongoDB connected for ML service: {MONGO_DB}")
    except Exception as exc:
        print(f"MongoDB is not reachable at startup: {exc}")
        db = None
    models["student"] = train_model("student", 5)
    models["mentor"] = train_model("mentor", 5)
    models["idea"] = train_model("idea", 5)
    print("Random Forest models trained with documented synthetic starter data")


@app.on_event("shutdown")
def shutdown() -> None:
    if client is not None:
        client.close()


def collection(name: str):
    if db is None:
        raise HTTPException(status_code=503, detail="MongoDB is not connected. Start MongoDB and restart the ML service.")
    return db[name]


def student_student_features(source: dict, candidate: dict) -> list[float]:
    skills_a, skills_b = student_skills(source), student_skills(candidate)
    tech_a = " ".join([skills_a, as_text(source.get("bio")), as_text(source.get("department"))])
    tech_b = " ".join([skills_b, as_text(candidate.get("bio")), as_text(candidate.get("department"))])
    year_a, year_b = source.get("year"), candidate.get("year")
    try:
        year_proximity = max(0.0, 1.0 - abs(float(year_a) - float(year_b)) / 4.0)
    except (TypeError, ValueError):
        year_proximity = 0.5
    return [
        overlap(skills_a, skills_b),
        overlap(tech_a, tech_b),
        float(bool(source.get("department") and candidate.get("department") and str(source["department"]).lower() == str(candidate["department"]).lower())),
        float(bool(source.get("college") and candidate.get("college") and str(source["college"]).lower() == str(candidate["college"]).lower())),
        year_proximity,
    ]


def student_mentor_features(student: dict, mentor: dict) -> list[float]:
    student_profile = " ".join([student_skills(student), as_text(student.get("bio")), as_text(student.get("department"))])
    mentor_profile = " ".join([as_text(mentor.get("expertise")), as_text(mentor.get("designation")), as_text(mentor.get("bio")), as_text(mentor.get("organization"))])
    try:
        experience = min(float(mentor.get("experience", 0)) / 15.0, 1.0)
    except (TypeError, ValueError):
        experience = 0.0
    return [
        overlap(student_skills(student), mentor.get("expertise")),
        overlap(student_profile, mentor_profile),
        contains_overlap(student_profile, mentor_profile),
        experience,
        float(bool(student.get("department") and mentor.get("expertise") and overlap(student.get("department"), mentor.get("expertise")) > 0)),
    ]


def idea_student_features(idea: dict, student: dict) -> list[float]:
    required = idea_skills(idea)
    student_profile = " ".join([student_skills(student), as_text(student.get("bio")), as_text(student.get("department"))])
    return [
        contains_overlap(required, student_skills(student)),
        overlap(idea.get("technologyStack"), student_skills(student)),
        overlap(idea.get("category"), student.get("department")),
        overlap(" ".join([as_text(idea.get("description")), as_text(idea.get("problemStatement"))]), student_profile),
        min(len(tokens(student_skills(student))) / 10.0, 1.0),
    ]


def score(model: RandomForestClassifier, features: list[float]) -> float:
    return float(model.predict_proba([features])[0][1])


def public_student(student: dict, match_score: float) -> dict:
    return {
        "student_id": student.get("student_id"),
        "first_name": student.get("first_name", ""),
        "last_name": student.get("last_name", ""),
        "department": student.get("department", ""),
        "college": student.get("college", ""),
        "year": student.get("year", ""),
        "skills": student.get("skills", []),
        "bio": student.get("bio", ""),
        "score": round(match_score * 100, 1),
        "match_percentage": round(match_score * 100, 1),
        "reason": "Ranked by Random Forest using skill, profile, and context features.",
    }


def public_mentor(mentor: dict, match_score: float) -> dict:
    return {
        "mentor_id": mentor.get("mentor_id"),
        "first_name": mentor.get("first_name", ""),
        "last_name": mentor.get("last_name", ""),
        "expertise": mentor.get("expertise", ""),
        "designation": mentor.get("designation", ""),
        "organization": mentor.get("organization", ""),
        "experience": mentor.get("experience", ""),
        "bio": mentor.get("bio", ""),
        "score": round(match_score * 100, 1),
        "match_percentage": round(match_score * 100, 1),
        "reason": "Ranked by Random Forest using expertise and profile features.",
    }


@app.get("/")
def health() -> dict:
    return {"service": APP_NAME, "status": "running", "algorithm": "RandomForestClassifier", "database_connected": db is not None}


@app.get("/health/model")
def model_health() -> dict:
    return {"algorithm": "RandomForestClassifier", "models": model_metrics}


@app.get("/api/recommendations/students/{student_id}")
def recommend_students(student_id: int, limit: int = 10) -> list[dict]:
    students = list(collection("students").find({"student_id": {"$ne": student_id}}, {"password": 0}).limit(1000))
    source = collection("students").find_one({"student_id": student_id}, {"password": 0})
    if not source:
        raise HTTPException(status_code=404, detail="Student not found")
    ranked = []
    for candidate in students:
        features = student_student_features(source, candidate)
        ranked.append((score(models["student"], features), candidate))
    ranked.sort(key=lambda item: item[0], reverse=True)
    return [public_student(student, value) for value, student in ranked[:max(1, min(limit, 50))]]


@app.get("/api/recommendations/mentors/{student_id}")
def recommend_mentors(student_id: int, limit: int = 10) -> list[dict]:
    student = collection("students").find_one({"student_id": student_id}, {"password": 0})
    if not student:
        raise HTTPException(status_code=404, detail="Student not found")
    mentors = list(collection("mentors").find({}, {"password": 0}).limit(1000))
    ranked = [(score(models["mentor"], student_mentor_features(student, mentor)), mentor) for mentor in mentors]
    ranked.sort(key=lambda item: item[0], reverse=True)
    return [public_mentor(mentor, value) for value, mentor in ranked[:max(1, min(limit, 50))]]


@app.get("/api/recommendations/ideas/{idea_id}/students")
def recommend_students_for_idea(idea_id: str, limit: int = 10) -> list[dict]:
    if not ObjectId.is_valid(idea_id):
        raise HTTPException(status_code=400, detail="Invalid idea ID")
    idea = collection("ideas").find_one({"_id": ObjectId(idea_id)})
    if not idea:
        raise HTTPException(status_code=404, detail="Idea not found")
    students = list(collection("students").find({"student_id": {"$ne": int(idea.get("student_id", -1))}}, {"password": 0}).limit(1000))
    ranked = [(score(models["idea"], idea_student_features(idea, student)), student) for student in students]
    ranked.sort(key=lambda item: item[0], reverse=True)
    return [public_student(student, value) for value, student in ranked[:max(1, min(limit, 50))]]
