const express = require("express");
const cors = require("cors");
const { MongoClient, ObjectId } = require("mongodb");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const axios = require("axios");
const path = require("path");
const fs = require("fs");
const app = express();

app.use(cors());
app.use(express.json({ limit: "28mb" }));
const uploadDirectory = path.join(__dirname, "uploads");
fs.mkdirSync(uploadDirectory, { recursive: true });
const allowedUploadExtensions = new Set([".pdf", ".doc", ".docx", ".ppt", ".pptx", ".xls", ".xlsx", ".txt", ".csv", ".png", ".jpg", ".jpeg", ".zip"]);

const PORT = Number(process.env.PORT) || 5000;

const mongoURL = process.env.MONGODB_URI || "mongodb://127.0.0.1:27017";
const client = new MongoClient(mongoURL);

let db;
// JWT authentication middleware
function authenticateToken(req, res, next) {
  const authHeader = req.headers["authorization"];

  const token = authHeader && authHeader.split(" ")[1];

  if (!token) {
    return res.status(401).json({
      message: "Access token required"
    });
  }

  jwt.verify(token, process.env.JWT_SECRET, (error, user) => {
    if (error) {
      return res.status(403).json({
        message: "Invalid or expired token"
      });
    }

    req.user = user;
    next();
  });
}
function authorizeRole(role) {
  return (req, res, next) => {
    if (req.user.role !== role) {
      return res.status(403).json({
        message: "Access denied"
      });
    }

    next();
  };
}

function optionalAuthenticateToken(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) return next();
  jwt.verify(token, process.env.JWT_SECRET, (error, user) => {
    if (!error) req.user = user;
    next();
  });
}

async function getIdeaAccess(idea, user) {
  if (!idea || !user) return { allowed: false, owner: false, member: false, visibility: "public" };
  const owner = user.role === "student" && Number(idea.student_id) === Number(user.student_id);
  const team = await db.collection("teams").findOne({ idea_id: idea._id.toString() });
  const member = Boolean(team && user.role === "student" && await db.collection("team_members").findOne({ team_id: Number(team.team_id), student_id: Number(user.student_id) }));
  const setting = await db.collection("privacy_settings").findOne({ idea_id: idea._id.toString() });
  const visibility = String(setting?.visibility || idea.visibility || "public").toLowerCase();
  let collegeAllowed = false;
  if (visibility === "college" && user.role === "student" && !owner && !member) {
    const [ownerRecord, viewerRecord] = await Promise.all([
      db.collection("students").findOne({ student_id: Number(idea.student_id) }),
      db.collection("students").findOne({ student_id: Number(user.student_id) })
    ]);
    collegeAllowed = Boolean(ownerRecord?.college && viewerRecord?.college && ownerRecord.college.trim().toLowerCase() === viewerRecord.college.trim().toLowerCase());
  }
  const allowed = owner || member || (visibility === "private" && user.role === "mentor") ||
    (visibility === "public" && ["student", "mentor"].includes(user.role)) ||
    (visibility === "college" && (collegeAllowed || user.role === "mentor"));
  return { allowed, owner, member, visibility, team };
}
async function mentorHasAcceptedGuidance(mentorId, ideaId) {
  if (!mentorId || !ideaId) return false;
  return Boolean(await db.collection("collaboration_requests").findOne({ mentor_id: Number(mentorId), idea_id: String(ideaId), request_status: "Accepted" }));
}
require("dotenv").config();
async function startServer() {
  try {
    await client.connect();

    db = client.db(process.env.MONGODB_DB || "innobridge");

    console.log("MongoDB connected successfully");

    app.get("/", (req, res) => {
      res.send("InnoBridge Backend is running!");
    });

    // Create a new idea

    // Create a new idea
    app.post("/api/ideas", authenticateToken, async (req, res) => {
      try {
        // 1. Check whether the user is a student
        if (req.user.role !== "student") {
          return res.status(403).json({
            message: "Only students can create ideas"
          });
        }

        // 2. Get data from the frontend request
        const {
          title,
          description,
          category,
          requiredSkills,
          technologyStack,
          problemStatement,
          expectedOutcome,
          status
        } = req.body;

        // 3. Validate required fields
        if (
          !title ||
          !description ||
          !category ||
          !requiredSkills ||
          !technologyStack ||
          !problemStatement ||
          !expectedOutcome
        ) {
          return res.status(400).json({
            message: "All required fields must be provided"
          });
        }

        // Record ownership and submission time on the server (never accept these from the client).
        const author = await db.collection("students").findOne(
          { student_id: Number(req.user.student_id) },
          { projection: { password: 0 } }
        );
        const submittedAt = new Date();

        // 4. Create the idea object
        const idea = {
          title,
          description,
          category,
          requiredSkills,
          technologyStack,
          problemStatement,
          expectedOutcome,
          status: status || "open",
          student_id: Number(req.user.student_id),
          original_author_id: Number(req.user.student_id),
          original_author_name: author ? `${author.first_name || ""} ${author.last_name || ""}`.trim() : "InnoBridge student",
          submitted_at: submittedAt,
          created_at: submittedAt
        };

        // 5. Save the idea in MongoDB
        const result = await db.collection("ideas").insertOne(idea);

        // 6. Send success response to the frontend
        return res.status(201).json({
          message: "Idea created successfully",
          ideaId: result.insertedId
        });

      } catch (error) {
        console.error("Error creating idea:", error);

        return res.status(500).json({
          message: "Failed to create idea",
          error: error.message
        });
      }
    });

    // Create a new student
    // Register a new student
    app.post("/api/students", async (req, res) => {
      try {
        const {
          first_name,
          last_name,
          email,
          password,
          phone,
          department,
          college,
          year,
          skills,
          bio,
          profile_photo
        } = req.body;

        // Check whether email already exists
        const existingStudent = await db.collection("students")
          .findOne({ email: email });

        if (existingStudent) {
          return res.status(400).json({
            message: "Email already registered"
          });
        }

        // Hash password
        const hashedPassword = await bcrypt.hash(password, 10);

        const lastStudent = await db.collection("students")
          .find({})
          .sort({ student_id: -1 })
          .limit(1)
          .toArray();

        const nextStudentId =
          lastStudent.length > 0
            ? lastStudent[0].student_id + 1
            : 1;

        const student = {
          student_id: nextStudentId,
          first_name,
          last_name,
          email,
          password: hashedPassword,
          phone,
          department,
          college,
          year,
          skills,
          bio,
          profile_photo,
          created_at: new Date()
        };

        await db.collection("students").insertOne(student);

        res.status(201).json({
          message: "Student registered successfully",
          student_id: student.student_id
        });

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to register student"
        });
      }
    });

    // Student login
    app.post("/api/login", async (req, res) => {
      try {
        const { email, password } = req.body;

        // Find student by email
        const student = await db.collection("students").findOne({
          email: email
        });

        if (!student) {
          return res.status(401).json({
            message: "Invalid email or password"
          });
        }

        // Compare entered password with hashed password
        const passwordMatch = await bcrypt.compare(
          password,
          student.password
        );

        if (!passwordMatch) {
          return res.status(401).json({
            message: "Invalid email or password"
          });
        }

        // Create JWT token
        const token = jwt.sign(
          {
            student_id: student.student_id,
            email: student.email,
            role: "student"
          },
          process.env.JWT_SECRET,
          {
            expiresIn: "1h"
          }
        );

        res.status(200).json({
          message: "Login successful",
          token: token,
          student_id: student.student_id
        });

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Login failed"
        });
      }
    });

    // Mentor Login
    app.post("/api/mentor-login", async (req, res) => {
      try {
        const { email, password } = req.body;

        const mentor = await db.collection("mentors").findOne({ email });

        if (!mentor) {
          return res.status(401).json({
            message: "Invalid email or password"
          });
        }

        const passwordMatch = await bcrypt.compare(password, mentor.password);

        if (!passwordMatch) {
          return res.status(401).json({
            message: "Invalid email or password"
          });
        }

        const token = jwt.sign(
          {
            mentor_id: mentor.mentor_id,
            email: mentor.email,
            role: "mentor"
          },
          process.env.JWT_SECRET,
          {
            expiresIn: "1h"
          }
        );

        res.status(200).json({
          message: "Login successful",
          token: token,
          mentor_id: mentor.mentor_id
        });

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Login failed"
        });
      }
    });
    // Create a new mentor
    app.post("/api/mentors", async (req, res) => {
      try {
        const {
          first_name,
          last_name,
          email,
          password,
          phone,
          expertise,
          organization,
          designation,
          experience,
          bio,
          profile_photo
        } = req.body;

        const lastMentor = await db.collection("mentors")
          .find({})
          .sort({ mentor_id: -1 })
          .limit(1)
          .toArray();

        const nextMentorId =
          lastMentor.length > 0
            ? lastMentor[0].mentor_id + 1
            : 1;

        const hashedPassword = await bcrypt.hash(password, 10);

        const mentor = {
          mentor_id: nextMentorId,
          first_name,
          last_name,
          email,
          password: hashedPassword,
          phone,
          expertise,
          organization,
          designation,
          experience,
          bio,
          profile_photo,
          created_at: new Date()
        };

        await db.collection("mentors").insertOne(mentor);

        res.status(201).json({
          message: "Mentor created successfully",
          mentor_id: mentor.mentor_id
        });

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to create mentor"
        });
      }
    });

    // Create a collaboration request
    app.post("/api/collaboration-requests", authenticateToken, async (req, res) => {
      try {

        if (req.user.role !== "student") {
          return res.status(403).json({
            message: "Only students can send guidance requests"
          });
        }

        const {
          idea_id,
          mentor_id,
          request_message
        } = req.body || {};

        const student_id = req.user.student_id;
        const mentor = await db.collection("mentors").findOne({
          mentor_id: parseInt(mentor_id)
        });

        if (!mentor) {
          return res.status(404).json({
            message: "Mentor not found"
          });
        }

        const idea = await db.collection("ideas").findOne({
          _id: new ObjectId(idea_id)
        });

        if (!idea) {
          return res.status(404).json({
            message: "Idea not found"
          });
        }
        if (idea.student_id !== student_id) {
          return res.status(403).json({
            message: "You can only send guidance requests for your own idea"
          });
        }

        const existingRequest = await db.collection("collaboration_requests").findOne({
          idea_id: idea_id,
          student_id: student_id,
          mentor_id: parseInt(mentor_id),
          request_status: "Pending"
        });

        if (existingRequest) {
          return res.status(400).json({
            message: "A guidance request is already pending"
          });
        }

        // Keep the rest of your existing code below this point

        const lastRequest = await db.collection("collaboration_requests")
          .find({})
          .sort({ request_id: -1 })
          .limit(1)
          .toArray();

        const nextRequestId =
          lastRequest.length > 0 ? lastRequest[0].request_id + 1 : 1;

        const collaborationRequest = {
          request_id: nextRequestId,
          idea_id,
          student_id,
          mentor_id: parseInt(mentor_id),
          request_message,
          request_status: "Pending",
          request_date: new Date()
        };

        await db.collection("collaboration_requests")
          .insertOne(collaborationRequest);

        res.status(201).json({
          message: "Guidance request sent successfully",
          request_id: collaborationRequest.request_id
        });

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to create guidance request"
        });
      }
    });

    // Create a new team
    app.post("/api/teams", authenticateToken, async (req, res) => {
      try {
        // Only students can create teams
        if (req.user.role !== "student") {
          return res.status(403).json({
            message: "Only students can create teams"
          });
        }

        const {
          idea_id,
          team_name,
          team_description
        } = req.body;

        const student_id = req.user.student_id;

        // Check whether the idea exists
        const idea = await db.collection("ideas").findOne({
          _id: new ObjectId(idea_id)
        });

        if (!idea) {
          return res.status(404).json({
            message: "Idea not found"
          });
        }

        // Check whether the logged-in student owns the idea
        if (idea.student_id !== student_id) {
          return res.status(403).json({
            message: "You can only create a team for your own idea"
          });
        }

        // Create team ID
        const lastTeam = await db.collection("teams")
          .find({})
          .sort({ team_id: -1 })
          .limit(1)
          .toArray();

        const nextTeamId =
          lastTeam.length > 0 ? lastTeam[0].team_id + 1 : 1;

        const team = {
          team_id: nextTeamId,
          idea_id: idea_id,
          team_name: team_name,
          team_description: team_description,
          created_at: new Date()
        };

        await db.collection("teams").insertOne(team);
        await db.collection("team_members").updateOne(
          { team_id: Number(team.team_id), student_id: Number(student_id) },
          { $setOnInsert: { member_id: Date.now(), team_id: Number(team.team_id), student_id: Number(student_id), joined_at: new Date(), member_role: "owner" } },
          { upsert: true }
        );

        res.status(201).json({
          message: "Team created successfully",
          team_id: team.team_id
        });

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to create team"
        });
      }
    });

    // Add a student to a team
    app.post("/api/team-members", authenticateToken, async (req, res) => {
      return res.status(410).json({ message: "Direct team additions are disabled. Students must request to join, and the project owner must approve the request." });
    });

    // Create a progress record
    app.post("/api/progress", authenticateToken, async (req, res) => {
      try {
        // Only students can submit progress
        if (req.user.role !== "student") {
          return res.status(403).json({
            message: "Only students can submit progress"
          });
        }

        const {
          team_id,
          progress_description,
          progress_percentage
        } = req.body;
        if (progress_percentage < 0 || progress_percentage > 100) {
          return res.status(400).json({
            message: "Progress percentage must be between 0 and 100"
          });
        }

        const student_id = req.user.student_id;

        // Check whether the team exists
        const team = await db.collection("teams").findOne({
          team_id: parseInt(team_id)
        });

        if (!team) {
          return res.status(404).json({
            message: "Team not found"
          });
        }

        // Check whether the logged-in student is a member of the team
        const teamMember = await db.collection("team_members").findOne({
          team_id: parseInt(team_id),
          student_id: student_id
        });

        if (!teamMember) {
          return res.status(403).json({
            message: "You are not a member of this team"
          });
        }

        // Create progress ID
        const lastProgress = await db.collection("progress")
          .find({})
          .sort({ progress_id: -1 })
          .limit(1)
          .toArray();

        const nextProgressId =
          lastProgress.length > 0 ? lastProgress[0].progress_id + 1 : 1;

        const progress = {
          progress_id: nextProgressId,
          team_id: parseInt(team_id),
          student_id: student_id,
          progress_description: progress_description,
          progress_percentage: progress_percentage,
          progress_date: new Date()
        };

        await db.collection("progress").insertOne(progress);

        res.status(201).json({
          message: "Progress submitted successfully",
          progress_id: progress.progress_id
        });

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to submit progress"
        });
      }
    });

    // Create feedback
    app.post("/api/feedback", authenticateToken, async (req, res) => {
      try {
        // Only mentors can provide feedback
        if (req.user.role !== "mentor") {
          return res.status(403).json({
            message: "Only mentors can provide feedback"
          });
        }

        const { team_id, idea_id, comments, suggestions, rating } = req.body || {};
        const numericRating = Number(rating);
        if (!Number.isFinite(numericRating) || numericRating < 1 || numericRating > 5) {
          return res.status(400).json({
            message: "Rating must be between 1 and 5"
          });
        }

        // Get mentor ID from JWT
        const mentor_id = req.user.mentor_id;

        const team = await db.collection("teams").findOne({ team_id: Number(team_id) });
        if (!team) return res.status(404).json({ message: "Project team not found" });
        const linkedIdeaId = String(idea_id || team.idea_id);
        if (linkedIdeaId !== String(team.idea_id)) return res.status(400).json({ message: "The selected idea does not belong to this team" });
        const guidance = await db.collection("collaboration_requests").findOne({
          mentor_id: Number(req.user.mentor_id), idea_id: linkedIdeaId, request_status: "Accepted"
        });
        if (!guidance) return res.status(403).json({ message: "You can provide feedback only for ideas whose guidance request you accepted" });

        // Create feedback ID
        const lastFeedback = await db.collection("feedback")
          .find({})
          .sort({ feedback_id: -1 })
          .limit(1)
          .toArray();

        const nextFeedbackId =
          lastFeedback.length > 0 ? lastFeedback[0].feedback_id + 1 : 1;

        const feedback = {
          feedback_id: nextFeedbackId,
          mentor_id: mentor_id,
          team_id: Number(team_id),
          idea_id: linkedIdeaId,
          request_id: guidance.request_id,
          comments: String(comments || "").slice(0, 5000),
          suggestions: String(suggestions || "").slice(0, 5000),
          rating: numericRating,
          feedback_date: new Date(),
          created_at: new Date()
        };

        // Save feedback
        await db.collection("feedback").insertOne(feedback);


        // ----------------------------------------
        // CREATE NOTIFICATION FOR TEAM STUDENTS
        // ----------------------------------------

        const teamMembers = await db.collection("team_members")
          .find({
            team_id: team_id
          })
          .toArray();

        const lastNotification = await db.collection("notifications")
          .find({})
          .sort({ notification_id: -1 })
          .limit(1)
          .toArray();

        let nextNotificationId =
          lastNotification.length > 0
            ? lastNotification[0].notification_id + 1
            : 1;

        for (const member of teamMembers) {

          const notification = {
            notification_id: nextNotificationId,
            student_id: member.student_id,
            mentor_id: mentor_id,
            title: "New Feedback Received",
            message: "Your mentor has provided feedback on your project.",
            notification_type: "feedback",
            is_read: false,
            created_at: new Date()
          };

          await db.collection("notifications")
            .insertOne(notification);

          nextNotificationId++;
        }


        // ----------------------------------------
        // RESPONSE
        // ----------------------------------------

        res.status(201).json({
          message: "Feedback created successfully",
          feedback_id: feedback.feedback_id
        });

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to create feedback"
        });
      }
    });
    // Create a notification
    app.post("/api/notifications", authenticateToken, async (req, res) => {
      try {
        const {
          student_id,
          mentor_id,
          title,
          message,
          notification_type
        } = req.body;

        const lastNotification = await db.collection("notifications")
          .find({})
          .sort({ notification_id: -1 })
          .limit(1)
          .toArray();

        const nextNotificationId =
          lastNotification.length > 0
            ? lastNotification[0].notification_id + 1
            : 1;

        const notification = {
          notification_id: nextNotificationId,
          student_id,
          mentor_id,
          title,
          message,
          notification_type,
          is_read: false,
          created_at: new Date()
        };
        await db.collection("notifications").insertOne(notification);

        res.status(201).json({
          message: "Notification created successfully",
          notification_id: notification.notification_id
        });

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to create notification"
        });
      }
    });

    // Create privacy settings for an idea
    app.post("/api/privacy-settings", authenticateToken, async (req, res) => {
      try {
        // Only students can manage privacy settings
        if (req.user.role !== "student") {
          return res.status(403).json({
            message: "Only students can manage privacy settings"
          });
        }

        const { idea_id } = req.body;
        const visibility = String(req.body.visibility || "").toLowerCase();
        if (!["public", "college", "private"].includes(visibility)) {
          return res.status(400).json({ message: "Visibility must be public, college, or private" });
        }

        if (!ObjectId.isValid(idea_id)) {
          return res.status(400).json({
            message: "Invalid idea ID"
          });
        }

        const student_id = req.user.student_id;

        // Check whether the idea exists
        const idea = await db.collection("ideas").findOne({
          _id: new ObjectId(idea_id)
        });

        if (!idea) {
          return res.status(404).json({
            message: "Idea not found"
          });
        }

        // Only the owner can change privacy settings
        if (idea.student_id !== student_id) {
          return res.status(403).json({
            message: "You can only change privacy settings for your own idea"
          });
        }

        await db.collection("ideas").updateOne({ _id: new ObjectId(idea_id) }, { $set: { visibility, updated_at: new Date() } });

        // Check whether privacy settings already exist
        const existingSettings = await db.collection("privacy_settings")
          .findOne({
            idea_id: idea_id
          });

        if (existingSettings) {
          // Update existing settings
          await db.collection("privacy_settings").updateOne(
            {
              idea_id: idea_id
            },
            {
              $set: {
                visibility: visibility,
                updated_at: new Date()
              }
            }
          );

          return res.status(200).json({
            message: "Privacy settings updated successfully"
          });
        }

        // Create new privacy settings
        const lastPrivacySetting = await db.collection("privacy_settings")
          .find({})
          .sort({ privacy_id: -1 })
          .limit(1)
          .toArray();

        const nextPrivacyId =
          lastPrivacySetting.length > 0
            ? lastPrivacySetting[0].privacy_id + 1
            : 1;

        const privacySettings = {
          privacy_id: nextPrivacyId,
          idea_id: idea_id,
          student_id: student_id,
          visibility: visibility,
          created_at: new Date()
        };

        await db.collection("privacy_settings")
          .insertOne(privacySettings);

        res.status(201).json({
          message: "Privacy settings created successfully",
          privacy_id: privacySettings.privacy_id
        });

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to manage privacy settings"
        });
      }
    });
    app.post("/api/mentor/guidance-requests/:request_id/accept", authenticateToken, async (req, res) => {
      try {
        if (req.user.role !== "mentor") {
          return res.status(403).json({
            message: "Only mentors can accept guidance requests"
          });
        }

        const mentor_id = req.user.mentor_id;
        const request_id = parseInt(req.params.request_id);

        // First find the request using only request_id
        const request = await db.collection("collaboration_requests")
          .findOne({
            request_id: request_id
          });

        if (!request) {
          return res.status(404).json({
            message: "Guidance request not found"
          });
        }

        // Check whether the request belongs to the logged-in mentor
        if (request.mentor_id !== mentor_id) {
          return res.status(403).json({
            message: "You can only accept requests sent to you"
          });
        }
        if (request.request_status !== "Pending") {
          return res.status(400).json({
            message: "This guidance request has already been processed"
          });
        }

        // Accept the request
        await db.collection("collaboration_requests").updateOne(
          {
            request_id: request_id
          },
          {
            $set: {
              request_status: "Accepted"
            }
          }
        );

        // Ensure an accepted guidance project has a team record so its report and shared files are available in the mentor workspace.
        const guidanceIdea = ObjectId.isValid(String(request.idea_id)) ? await db.collection("ideas").findOne({ _id: new ObjectId(String(request.idea_id)) }) : null;
        if (guidanceIdea) {
          let guidanceTeam = await db.collection("teams").findOne({ idea_id: String(guidanceIdea._id) });
          if (!guidanceTeam) {
            const latestTeam = await db.collection("teams").find({}).sort({ team_id: -1 }).limit(1).toArray();
            const newTeamId = latestTeam.length ? Number(latestTeam[0].team_id) + 1 : 1;
            guidanceTeam = { team_id: newTeamId, idea_id: String(guidanceIdea._id), team_name: guidanceIdea.title || "Project team", team_description: guidanceIdea.description || "", created_at: new Date() };
            await db.collection("teams").insertOne(guidanceTeam);
            await db.collection("team_members").updateOne({ team_id: newTeamId, student_id: Number(guidanceIdea.student_id) }, { $setOnInsert: { member_id: Date.now(), team_id: newTeamId, student_id: Number(guidanceIdea.student_id), joined_at: new Date(), member_role: "owner" } }, { upsert: true });
          }
        }

        // Create notification for the student
        const lastNotification = await db.collection("notifications")
          .find({})
          .sort({ notification_id: -1 })
          .limit(1)
          .toArray();

        const nextNotificationId =
          lastNotification.length > 0
            ? lastNotification[0].notification_id + 1
            : 1;

        const notification = {
          notification_id: nextNotificationId,
          student_id: request.student_id,
          mentor_id: mentor_id,
          title: "Guidance Request Accepted",
          message: "Your guidance request has been accepted by the mentor.",
          notification_type: "guidance_request",
          is_read: false,
          created_at: new Date()
        };

        await db.collection("notifications")
          .insertOne(notification);

        res.status(200).json({
          message: "Guidance request accepted successfully"
        });

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to accept guidance request"
        });
      }
    });
    app.post("/api/mentor/guidance-requests/:request_id/reject", authenticateToken, async (req, res) => {
      try {
        if (req.user.role !== "mentor") {
          return res.status(403).json({
            message: "Only mentors can reject guidance requests"
          });
        }

        const mentor_id = req.user.mentor_id;
        const request_id = parseInt(req.params.request_id);

        // First find the request using request_id
        const request = await db.collection("collaboration_requests")
          .findOne({
            request_id: request_id
          });

        if (!request) {
          return res.status(404).json({
            message: "Guidance request not found"
          });
        }

        // Check request ownership
        if (request.mentor_id !== mentor_id) {
          return res.status(403).json({
            message: "You can only reject requests sent to you"
          });
        }

        if (request.request_status !== "Pending") return res.status(400).json({ message: "This guidance request has already been processed" });

        // Reject the request
        await db.collection("collaboration_requests").updateOne(
          {
            request_id: request_id
          },
          {
            $set: {
              request_status: "Rejected"
            }
          }
        );

        // Create notification for the student
        const lastNotification = await db.collection("notifications")
          .find({})
          .sort({ notification_id: -1 })
          .limit(1)
          .toArray();

        const nextNotificationId =
          lastNotification.length > 0
            ? lastNotification[0].notification_id + 1
            : 1;

        const notification = {
          notification_id: nextNotificationId,
          student_id: request.student_id,
          mentor_id: mentor_id,
          title: "Guidance Request Accepted",
          message: "Your guidance request has been accepted by the mentor.",
          notification_type: "guidance_request",
          is_read: false,
          created_at: new Date()
        };

        await db.collection("notifications")
          .insertOne(notification);

        res.status(200).json({
          message: "Guidance request rejected successfully"
        });

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to reject guidance request"
        });
      }
    });

    // Get all students
    app.get("/api/students", authenticateToken, async (req, res) => {
      try {
        const students = await db.collection("students").find(
          {},
          {
            projection: {
              password: 0
            }
          }
        ).toArray();

        res.status(200).json(students);

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to fetch students"
        });
      }
    });

    // Students can manage their own ideas, including ideas hidden from public discovery.
    app.get("/api/student/ideas", authenticateToken, async (req, res) => {
      try {
        if (req.user.role !== "student") {
          return res.status(403).json({ message: "Only students can view their ideas" });
        }

        const ideas = await db.collection("ideas")
          .find({ student_id: req.user.student_id })
          .toArray();
        const settings = await db.collection("privacy_settings")
          .find({ student_id: req.user.student_id })
          .toArray();
        const visibilityByIdea = new Map(settings.map((setting) => [setting.idea_id, setting.visibility]));

        res.status(200).json(ideas.map((idea) => ({
          ...idea,
          visibility: visibilityByIdea.get(idea._id.toString()) || idea.visibility || "public"
        })));
      } catch (error) {
        console.error(error);
        res.status(500).json({ message: "Failed to fetch your ideas" });
      }
    });

    // Privacy-aware discovery: only previews are returned here.
    app.get("/api/ideas", authenticateToken, async (req, res) => {
      try {
        const allIdeas = await db.collection("ideas").find({}).sort({ created_at: -1 }).toArray();
        const visibleIdeas = [];
        for (const idea of allIdeas) {
          const access = await getIdeaAccess(idea, req.user);
          const discoverable = access.owner || access.member || access.visibility === "public" ||
            (access.visibility === "college" && access.allowed) ||
            (access.visibility === "private" && req.user.role === "mentor" && access.allowed);
          if (!discoverable) continue;
          const team = access.team || await db.collection("teams").findOne({ idea_id: idea._id.toString() });
          const owner = await db.collection("students").findOne({ student_id: Number(idea.student_id) }, { projection: { password: 0 } });
          visibleIdeas.push({
            _id: idea._id, title: idea.title, description: idea.description, category: idea.category,
            requiredSkills: idea.requiredSkills, ownerName: idea.original_author_name || (owner ? `${owner.first_name || ""} ${owner.last_name || ""}`.trim() : "InnoBridge student"),
            original_author_id: idea.original_author_id ?? idea.student_id,
            original_author_name: idea.original_author_name || (owner ? `${owner.first_name || ""} ${owner.last_name || ""}`.trim() : "InnoBridge student"),
            submitted_at: idea.submitted_at || idea.created_at || null,
            student_id: idea.student_id, visibility: access.visibility, team_id: team?.team_id || null,
            isOwner: access.owner, isMember: access.member
          });
        }
        res.status(200).json(visibleIdeas);
      } catch (error) {
        console.error("Failed to fetch discoverable ideas:", error);
        res.status(500).json({ message: "Failed to fetch ideas" });
      }
    });

    // Update or delete an idea: only its student owner may change it.
    app.put("/api/ideas/:ideaId", authenticateToken, async (req, res) => {
      try {
        if (req.user.role !== "student" || !ObjectId.isValid(req.params.ideaId)) return res.status(403).json({ message: "Only the idea owner can edit this idea" });
        const ideaId = new ObjectId(req.params.ideaId);
        const existing = await db.collection("ideas").findOne({ _id: ideaId });
        if (!existing) return res.status(404).json({ message: "Idea not found" });
        if (Number(existing.student_id) !== Number(req.user.student_id)) return res.status(403).json({ message: "You can edit only your own ideas" });
        const allowed = ["title", "description", "category", "requiredSkills", "technologyStack", "problemStatement", "expectedOutcome", "status"];
        const updates = {};
        for (const key of allowed) if (req.body && req.body[key] !== undefined) updates[key] = req.body[key];
        if (!updates.title || !updates.description || !updates.category) return res.status(400).json({ message: "Title, description, and category are required" });
        updates.updated_at = new Date();
        await db.collection("ideas").updateOne({ _id: ideaId }, { $set: updates });
        res.json({ message: "Idea updated successfully" });
      } catch (error) { console.error(error); res.status(500).json({ message: "Failed to update idea" }); }
    });

    app.delete("/api/ideas/:ideaId", authenticateToken, async (req, res) => {
      try {
        if (req.user.role !== "student" || !ObjectId.isValid(req.params.ideaId)) return res.status(403).json({ message: "Only the idea owner can delete this idea" });
        const ideaId = new ObjectId(req.params.ideaId);
        const idea = await db.collection("ideas").findOne({ _id: ideaId });
        if (!idea) return res.status(404).json({ message: "Idea not found" });
        if (Number(idea.student_id) !== Number(req.user.student_id)) return res.status(403).json({ message: "You can delete only your own ideas" });
        const id = ideaId.toString();
        const teams = await db.collection("teams").find({ idea_id: id }).toArray();
        const teamIds = teams.map(t => Number(t.team_id));
        const files = await db.collection("team_files").find({ idea_id: id }).toArray();
        for (const file of files) { const filePath = path.join(uploadDirectory, path.basename(file.storage_name || "")); if (file.storage_name && fs.existsSync(filePath)) fs.unlinkSync(filePath); }
        await Promise.all([
          db.collection("ideas").deleteOne({ _id: ideaId }),
          db.collection("privacy_settings").deleteMany({ idea_id: id }),
          db.collection("collaboration_requests").deleteMany({ idea_id: id }),
          db.collection("team_files").deleteMany({ idea_id: id }),
          db.collection("teams").deleteMany({ idea_id: id }),
          db.collection("progress").deleteMany({ team_id: { $in: teamIds } }),
          db.collection("feedback").deleteMany({ team_id: { $in: teamIds } }),
          db.collection("team_members").deleteMany({ team_id: { $in: teamIds } }),
          db.collection("chat_messages").deleteMany({ scope: "team", scope_id: { $in: teamIds } })
        ]);
        res.json({ message: "Idea and its associated team files were deleted" });
      } catch (error) { console.error(error); res.status(500).json({ message: "Failed to delete idea" }); }
    });

    app.get("/api/ideas/:ideaId/details", authenticateToken, async (req, res) => {
      try {
        if (!ObjectId.isValid(req.params.ideaId)) return res.status(400).json({ message: "Invalid idea ID" });
        const idea = await db.collection("ideas").findOne({ _id: new ObjectId(req.params.ideaId) });
        if (!idea) return res.status(404).json({ message: "Idea not found" });
        const access = await getIdeaAccess(idea, req.user);
        let approvedMentor = false;
        if (req.user.role === "mentor") approvedMentor = Boolean(await db.collection("collaboration_requests").findOne({ mentor_id: Number(req.user.mentor_id), idea_id: String(idea._id), request_status: "Accepted" }));
        if (!(access.owner || access.member || approvedMentor)) return res.status(403).json({ message: "Join the team or receive accepted guidance access to view the full project report" });
        const teamId = Number(access.team?.team_id || -1);
        const [progress, files] = await Promise.all([
          db.collection("progress").find({ team_id: teamId }).sort({ progress_date: -1 }).toArray(),
          db.collection("team_files").find({ team_id: teamId }, { projection: { storage_name: 0 } }).sort({ uploaded_at: -1 }).toArray()
        ]);
        const members = access.team ? await db.collection("team_members").find({ team_id: Number(access.team.team_id) }).toArray() : [];
        const teamMembers = (await Promise.all(members.map(m => db.collection("students").findOne({ student_id: Number(m.student_id) }, { projection: { password: 0 } })))).filter(Boolean).map(m => ({ student_id: m.student_id, name: `${m.first_name || ""} ${m.last_name || ""}`.trim(), department: m.department || "" }));
        const guidance = await db.collection("collaboration_requests").find({ idea_id: String(idea._id), request_status: "Accepted" }).toArray();
        const projectMentors = (await Promise.all(guidance.map(g => db.collection("mentors").findOne({ mentor_id: Number(g.mentor_id) }, { projection: { password: 0 } })))).filter(Boolean).map(m => ({ mentor_id: m.mentor_id, name: `${m.first_name || ""} ${m.last_name || ""}`.trim(), designation: m.designation || m.expertise || "Mentor" }));
        res.json({ idea, team: access.team || null, teamMembers, mentors: projectMentors, progress, files });
      } catch (error) {
        console.error("Failed to fetch full project details:", error);
        res.status(500).json({ message: "Failed to fetch full project details" });
      }
    });

    // Get all mentors
    app.get("/api/mentors", authenticateToken, async (req, res) => {
      try {
        const mentors = await db.collection("mentors").find(
          {},
          {
            projection: {
              password: 0
            }
          }
        ).toArray();

        res.status(200).json(mentors);

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to fetch mentors"
        });
      }
    });

    // Get all collaboration requests
    app.get("/api/mentor/guidance-requests", authenticateToken, async (req, res) => {
      try {
        if (req.user.role !== "mentor") {
          return res.status(403).json({
            message: "Only mentors can view guidance requests"
          });
        }

        const mentor_id = req.user.mentor_id;

        const requests = await db.collection("collaboration_requests")
          .find({ mentor_id: mentor_id })
          .toArray();

        res.status(200).json(requests);

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to fetch guidance requests"
        });
      }
    });
    // Get all teams
    app.post("/api/team-join-requests", authenticateToken, async (req, res) => {
      try {
        if (req.user.role !== "student") return res.status(403).json({ message: "Only students can request to join teams" });
        let teamId = Number(req.body.team_id);
        let team = Number.isFinite(teamId) && teamId > 0
          ? await db.collection("teams").findOne({ team_id: teamId })
          : null;
        let idea;
        if (req.body.idea_id && ObjectId.isValid(String(req.body.idea_id))) {
          idea = await db.collection("ideas").findOne({ _id: new ObjectId(String(req.body.idea_id)) });
          if (!idea) return res.status(404).json({ message: "Project not found" });
          if (team && String(team.idea_id) !== String(idea._id)) return res.status(400).json({ message: "Team does not belong to this project" });
          if (!team) {
            team = await db.collection("teams").findOne({ idea_id: idea._id.toString() });
            if (!team) {
              const latest = await db.collection("teams").find({}).sort({ team_id: -1 }).limit(1).toArray();
              teamId = latest.length ? Number(latest[0].team_id) + 1 : 1;
              team = { team_id: teamId, idea_id: idea._id.toString(), team_name: idea.title, team_description: idea.description || "", created_at: new Date() };
              await db.collection("teams").insertOne(team);
              await db.collection("team_members").updateOne(
                { team_id: teamId, student_id: Number(idea.student_id) },
                { $setOnInsert: { member_id: Date.now(), team_id: teamId, student_id: Number(idea.student_id), joined_at: new Date(), member_role: "owner" } },
                { upsert: true }
              );
            }
          }
          teamId = Number(team.team_id);
        } else {
          if (!Number.isFinite(teamId) || teamId <= 0) return res.status(400).json({ message: "A valid idea_id or team_id is required" });
          if (!team) return res.status(404).json({ message: "Team not found" });
          idea = await db.collection("ideas").findOne({ _id: new ObjectId(String(team.idea_id)) });
        }
        if (!idea) return res.status(404).json({ message: "Project not found" });
        if (Number(idea.student_id) === Number(req.user.student_id)) return res.status(400).json({ message: "You own this project" });
        const access = await getIdeaAccess(idea, req.user);
        if (!["public", "college"].includes(access.visibility) || !access.allowed) return res.status(403).json({ message: "This project is not available for join requests from your account" });
        if (await db.collection("team_members").findOne({ team_id: teamId, student_id: Number(req.user.student_id) })) return res.status(400).json({ message: "You are already a member of this team" });
        if (await db.collection("team_join_requests").findOne({ team_id: teamId, student_id: Number(req.user.student_id), status: "pending" })) return res.status(409).json({ message: "You already have a pending request for this team" });
        const doc = { request_id: Date.now(), team_id: teamId, idea_id: idea._id.toString(), student_id: Number(req.user.student_id), message: String(req.body.message || "").slice(0, 1000), status: "pending", created_at: new Date() };
        await db.collection("team_join_requests").insertOne(doc);
        res.status(201).json({ message: "Team join request sent", request_id: doc.request_id });
      } catch (error) {
        console.error("Team join request failed:", error);
        res.status(500).json({ message: "Failed to request team membership" });
      }
    });

    app.get("/api/team-join-requests/mine", authenticateToken, async (req, res) => {
      try {
        if (req.user.role !== "student") return res.status(403).json({ message: "Only students can view their join requests" });
        const rows = await db.collection("team_join_requests").find({ student_id: Number(req.user.student_id) }).sort({ created_at: -1 }).toArray();
        res.json(rows);
      } catch (error) { console.error(error); res.status(500).json({ message: "Failed to fetch your join requests" }); }
    });

    app.get("/api/team-join-requests/owner", authenticateToken, async (req, res) => {
      try {
        if (req.user.role !== "student") return res.status(403).json({ message: "Only student owners can review requests" });
        const owned = await db.collection("ideas").find({ student_id: Number(req.user.student_id) }).project({ _id: 1 }).toArray();
        const ideaIds = owned.map((i) => i._id.toString());
        const teams = await db.collection("teams").find({ idea_id: { $in: ideaIds } }).project({ team_id: 1 }).toArray();
        const teamIds = teams.map((t) => Number(t.team_id));
        const rows = await db.collection("team_join_requests").find({ team_id: { $in: teamIds } }).sort({ created_at: -1 }).toArray();
        const result = await Promise.all(rows.map(async (r) => {
          const student = await db.collection("students").findOne({ student_id: Number(r.student_id) }, { projection: { password: 0 } });
          const team = await db.collection("teams").findOne({ team_id: Number(r.team_id) });
          return { ...r, student_name: student ? `${student.first_name || ""} ${student.last_name || ""}`.trim() : "Student", team_name: team?.team_name || "Team" };
        }));
        res.json(result);
      } catch (error) {
        console.error(error);
        res.status(500).json({ message: "Failed to fetch team join requests" });
      }
    });

    app.post("/api/team-join-requests/:requestId/:action", authenticateToken, async (req, res) => {
      try {
        if (req.user.role !== "student") return res.status(403).json({ message: "Only student owners can review requests" });
        const action = req.params.action;
        if (!["accept", "reject"].includes(action)) return res.status(400).json({ message: "Action must be accept or reject" });
        const joinRequest = await db.collection("team_join_requests").findOne({ request_id: Number(req.params.requestId) });
        if (!joinRequest) return res.status(404).json({ message: "Join request not found" });
        const team = await db.collection("teams").findOne({ team_id: Number(joinRequest.team_id) });
        const idea = team ? await db.collection("ideas").findOne({ _id: new ObjectId(team.idea_id) }) : null;
        if (!idea || Number(idea.student_id) !== Number(req.user.student_id)) return res.status(403).json({ message: "Only the project owner can review this request" });
        if (joinRequest.status !== "pending") return res.status(409).json({ message: "This request has already been reviewed" });
        if (action === "accept") await db.collection("team_members").updateOne(
          { team_id: Number(team.team_id), student_id: Number(joinRequest.student_id) },
          { $setOnInsert: { member_id: Date.now(), team_id: Number(team.team_id), student_id: Number(joinRequest.student_id), joined_at: new Date(), member_role: "member" } }, { upsert: true }
        );
        await db.collection("team_join_requests").updateOne({ request_id: joinRequest.request_id }, { $set: { status: action === "accept" ? "accepted" : "rejected", reviewed_at: new Date(), reviewed_by: Number(req.user.student_id) } });
        res.json({ message: action === "accept" ? "Student added to the team" : "Join request rejected" });
      } catch (error) {
        console.error(error);
        res.status(500).json({ message: "Failed to review team join request" });
      }
    });

    app.get("/api/teams/:teamId/files", authenticateToken, async (req, res) => {
      try {
        const teamId = Number(req.params.teamId);
        const team = await db.collection("teams").findOne({ team_id: teamId });
        if (!team) return res.status(404).json({ message: "Team not found" });
        const idea = await db.collection("ideas").findOne({ _id: new ObjectId(team.idea_id) });
        const access = await getIdeaAccess(idea, req.user);
        if (req.user.role === "mentor") {
          const guidance = await db.collection("collaboration_requests").findOne({ mentor_id: Number(req.user.mentor_id), idea_id: String(idea?._id || ""), request_status: "Accepted" });
          if (!guidance) return res.status(403).json({ message: "You can access files only for ideas whose guidance request you accepted" });
        }
        if (!access.allowed || !(access.owner || access.member || req.user.role === "mentor")) return res.status(403).json({ message: "Only team members and authorized mentors can access team files" });
        const files = await db.collection("team_files").find({ team_id: teamId }, { projection: { storage_name: 0 } }).sort({ uploaded_at: -1 }).toArray();
        res.json(files);
      } catch (error) { console.error(error); res.status(500).json({ message: "Failed to fetch team files" }); }
    });

    app.post("/api/teams/:teamId/files", authenticateToken, async (req, res) => {
      try {
        if (req.user.role !== "student") return res.status(403).json({ message: "Only team owners can upload files" });
        const teamId = Number(req.params.teamId);
        const team = await db.collection("teams").findOne({ team_id: teamId });
        if (!team) return res.status(404).json({ message: "Team not found" });
        const idea = await db.collection("ideas").findOne({ _id: new ObjectId(team.idea_id) });
        if (!idea || Number(idea.student_id) !== Number(req.user.student_id)) return res.status(403).json({ message: "Only the project owner can upload team files" });
        const { original_name, mime_type, file_data } = req.body || {};
        if (!original_name || !file_data) return res.status(400).json({ message: "Choose a file to upload" });
        const safeName = path.basename(String(original_name)).slice(0, 200);
        const extension = path.extname(safeName).toLowerCase();
        if (!allowedUploadExtensions.has(extension)) return res.status(400).json({ message: "File type not allowed. Upload documents, images, spreadsheets, presentations, CSV, or ZIP files." });
        if (typeof file_data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(file_data)) return res.status(400).json({ message: "Invalid file data" });
        const buffer = Buffer.from(file_data, "base64");
        if (!buffer.length || buffer.length > 20 * 1024 * 1024) return res.status(413).json({ message: "Files must be smaller than 20 MB" });
        const storageName = `${Date.now()}-${require("crypto").randomBytes(8).toString("hex")}${extension}`;
        fs.writeFileSync(path.join(uploadDirectory, storageName), buffer, { flag: "wx" });
        const fileDoc = {
          file_id: Date.now(), team_id: teamId, idea_id: idea._id.toString(),
          original_name: safeName, storage_name: storageName,
          mime_type: String(mime_type || "application/octet-stream").slice(0, 120), size: buffer.length,
          uploaded_by: Number(req.user.student_id), uploaded_at: new Date()
        };
        await db.collection("team_files").insertOne(fileDoc);
        res.status(201).json({ message: "File uploaded", file: { ...fileDoc, storage_name: undefined } });
      } catch (error) {
        console.error(error);
        res.status(500).json({ message: error.message || "Failed to upload file" });
      }
    });

    app.delete("/api/teams/:teamId/files/:fileId", authenticateToken, async (req, res) => {
      try {
        if (req.user.role !== "student") return res.status(403).json({ message: "Only the project owner can delete files" });
        const teamId = Number(req.params.teamId);
        const fileId = Number(req.params.fileId);
        const team = await db.collection("teams").findOne({ team_id: teamId });
        if (!team) return res.status(404).json({ message: "Team not found" });
        const idea = await db.collection("ideas").findOne({ _id: new ObjectId(String(team.idea_id)) });
        if (!idea || Number(idea.student_id) !== Number(req.user.student_id)) return res.status(403).json({ message: "Only the project owner can delete team files" });
        const file = await db.collection("team_files").findOne({ team_id: teamId, file_id: fileId });
        if (!file) return res.status(404).json({ message: "File not found" });
        await db.collection("team_files").deleteOne({ team_id: teamId, file_id: fileId });
        const filePath = path.join(uploadDirectory, path.basename(file.storage_name || ""));
        if (file.storage_name && fs.existsSync(filePath)) fs.unlinkSync(filePath);
        res.json({ message: "File deleted" });
      } catch (error) { console.error(error); res.status(500).json({ message: "Failed to delete file" }); }
    });

    app.get("/api/teams/:teamId/files/:fileId/download", authenticateToken, async (req, res) => {
      try {
        const teamId = Number(req.params.teamId);
        const fileDoc = await db.collection("team_files").findOne({ team_id: teamId, file_id: Number(req.params.fileId) });
        if (!fileDoc) return res.status(404).json({ message: "File not found" });
        const team = await db.collection("teams").findOne({ team_id: teamId });
        const idea = team ? await db.collection("ideas").findOne({ _id: new ObjectId(team.idea_id) }) : null;
        const access = await getIdeaAccess(idea, req.user);
        if (req.user.role === "mentor") {
          const guidance = await db.collection("collaboration_requests").findOne({ mentor_id: Number(req.user.mentor_id), idea_id: String(idea?._id || ""), request_status: "Accepted" });
          if (!guidance) return res.status(403).json({ message: "You can download files only for ideas whose guidance request you accepted" });
        }
        if (!access.allowed || !(access.owner || access.member || req.user.role === "mentor")) return res.status(403).json({ message: "Only team members and authorized mentors can download files" });
        const filePath = path.join(uploadDirectory, path.basename(fileDoc.storage_name));
        if (!fs.existsSync(filePath)) return res.status(410).json({ message: "Stored file is no longer available" });
        res.download(filePath, fileDoc.original_name);
      } catch (error) { console.error(error); res.status(500).json({ message: "Failed to download file" }); }
    });

    app.get("/api/teams", authenticateToken, async (req, res) => {
      try {
        let allTeams;
        if (req.user.role === "mentor") {
          const accepted = await db.collection("collaboration_requests").find({ mentor_id: Number(req.user.mentor_id), request_status: "Accepted" }).project({ idea_id: 1 }).toArray();
          const ideaIds = [...new Set(accepted.map((r) => String(r.idea_id)))];
          allTeams = await db.collection("teams").find({ idea_id: { $in: ideaIds } }).toArray();
        } else {
          allTeams = await db.collection("teams").find({}).toArray();
        }
        const teams = [];
        for (const team of allTeams) {
          const idea = await db.collection("ideas").findOne({ _id: new ObjectId(team.idea_id) });
          const access = await getIdeaAccess(idea, req.user);
          if (req.user.role === "mentor" ? Boolean(idea && allTeams.some(t => String(t.idea_id) === String(idea._id))) : (access.owner || access.member)) teams.push(team);
        }
        res.status(200).json(teams);
      } catch (error) {
        console.error(error);
        res.status(500).json({ message: "Failed to fetch teams" });
      }
    });

    // Get all team members
    app.get("/api/team-members", authenticateToken, async (req, res) => {
      try {
        const allMembers = await db.collection("team_members").find({}).toArray();
        const allowedTeamIds = new Set();
        const allTeams = await db.collection("teams").find({}).toArray();
        for (const team of allTeams) {
          const idea = await db.collection("ideas").findOne({ _id: new ObjectId(team.idea_id) });
          const access = await getIdeaAccess(idea, req.user);
          if (req.user.role === "mentor" ? await mentorHasAcceptedGuidance(req.user.mentor_id, idea?._id) : (access.owner || access.member)) allowedTeamIds.add(Number(team.team_id));
        }
        res.status(200).json(allMembers.filter((member) => allowedTeamIds.has(Number(member.team_id))));
      } catch (error) {
        console.error(error);
        res.status(500).json({ message: "Failed to fetch team members" });
      }
    });
    app.get("/api/student/teams", authenticateToken, async (req, res) => {
      try {
        if (req.user.role !== "student") {
          return res.status(403).json({
            message: "Only students can view their teams"
          });
        }

        const student_id = req.user.student_id;

        const memberships = await db.collection("team_members")
          .find({ student_id: student_id })
          .toArray();

        const teamIds = memberships.map(member => member.team_id);

        const teams = await db.collection("teams")
          .find({ team_id: { $in: teamIds } })
          .toArray();

        res.status(200).json(teams);

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to fetch student teams"
        });
      }
    });

    app.get("/api/teams/:team_id", authenticateToken, async (req, res) => {
      try {
        const team_id = parseInt(req.params.team_id);

        const team = await db.collection("teams").findOne({
          team_id: team_id
        });

        if (!team) {
          return res.status(404).json({ message: "Team not found" });
        }

        const idea = await db.collection("ideas").findOne({ _id: new ObjectId(team.idea_id) });
        const access = await getIdeaAccess(idea, req.user);
        const mentorApproved = req.user.role === "mentor" && await mentorHasAcceptedGuidance(req.user.mentor_id, idea?._id);
        if (!(access.owner || access.member || mentorApproved)) {
          return res.status(403).json({ message: "Join the team or receive accepted guidance access to view full project details" });
        }

        const members = await db.collection("team_members")
          .find({ team_id: team_id })
          .toArray();

        res.status(200).json({
          team: team,
          idea: idea,
          members: members
        });

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to fetch team details"
        });
      }
    });

    app.get("/api/teams/:team_id/members", authenticateToken, async (req, res) => {
      try {
        const team_id = parseInt(req.params.team_id);

        const team = await db.collection("teams").findOne({
          team_id: team_id
        });

        if (!team) return res.status(404).json({ message: "Team not found" });
        const idea = await db.collection("ideas").findOne({ _id: new ObjectId(team.idea_id) });
        const access = await getIdeaAccess(idea, req.user);
        const mentorApproved = req.user.role === "mentor" && await mentorHasAcceptedGuidance(req.user.mentor_id, idea?._id);
        if (!(access.owner || access.member || mentorApproved)) return res.status(403).json({ message: "Team membership or accepted guidance is required" });
        const teamMembers = await db.collection("team_members").find({ team_id: team_id }).toArray();

        res.status(200).json(teamMembers);

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to fetch team members"
        });
      }
    });

    // Get all progress records
    app.get("/api/progress", authenticateToken, async (req, res) => {
      try {
        const allProgress = await db.collection("progress").find({}).toArray();
        const allTeams = await db.collection("teams").find({}).toArray();
        const allowed = new Set();
        for (const team of allTeams) {
          const idea = await db.collection("ideas").findOne({ _id: new ObjectId(team.idea_id) });
          const access = await getIdeaAccess(idea, req.user);
          if (req.user.role === "mentor" ? await mentorHasAcceptedGuidance(req.user.mentor_id, idea?._id) : (access.owner || access.member)) allowed.add(Number(team.team_id));
        }
        res.status(200).json(allProgress.filter((item) => allowed.has(Number(item.team_id))));
      } catch (error) {
        console.error(error);
        res.status(500).json({ message: "Failed to fetch progress" });
      }
    });

    // Get all feedback
    app.get("/api/feedback", authenticateToken, async (req, res) => {
      try {
        if (req.user.role !== "mentor") {
          return res.status(403).json({
            message: "Only mentors can view feedback"
          });
        }

        const mentor_id = req.user.mentor_id;

        const acceptedRequests = await db.collection("collaboration_requests").find({ mentor_id: Number(mentor_id), request_status: "Accepted" }).project({ idea_id: 1 }).toArray();
        const acceptedIdeaIds = acceptedRequests.map((r) => String(r.idea_id));
        const feedback = await db.collection("feedback").find({ mentor_id: Number(mentor_id), idea_id: { $in: acceptedIdeaIds } }).sort({ feedback_date: -1 }).toArray();

        res.status(200).json(feedback);

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to fetch feedback"
        });
      }
    });

    app.get("/api/student/feedback", authenticateToken, async (req, res) => {
      try {
        if (req.user.role !== "student") {
          return res.status(403).json({
            message: "Only students can view team feedback"
          });
        }

        const student_id = req.user.student_id;

        // Find teams where the logged-in student is a member
        const teamMemberships = await db.collection("team_members")
          .find({
            student_id: student_id
          })
          .toArray();

        const teamIds = teamMemberships.map(member => member.team_id);

        // Find feedback for those teams
        const feedback = await db.collection("feedback")
          .find({
            team_id: { $in: teamIds }
          })
          .toArray();

        res.status(200).json(feedback);

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to fetch student feedback"
        });
      }
    });

    // Get all notifications
    app.get("/api/notifications", authenticateToken, async (req, res) => {
      try {
        if (req.user.role === "student") {

          const notifications = await db.collection("notifications")
            .find({
              student_id: req.user.student_id
            })
            .toArray();

          return res.status(200).json(notifications);
        }

        if (req.user.role === "mentor") {

          const notifications = await db.collection("notifications")
            .find({
              mentor_id: req.user.mentor_id
            })
            .toArray();

          return res.status(200).json(notifications);
        }

        return res.status(403).json({
          message: "Invalid user role"
        });

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to fetch notifications"
        });
      }
    });

    app.put("/api/notifications/:notification_id/read", authenticateToken, async (req, res) => {
      try {
        const notification_id = parseInt(req.params.notification_id);

        const notification = await db.collection("notifications").findOne({
          notification_id: notification_id
        });

        if (!notification) {
          return res.status(404).json({
            message: "Notification not found"
          });
        }

        // Check that the notification belongs to the logged-in user
        if (req.user.role === "student") {
          if (notification.student_id !== req.user.student_id) {
            return res.status(403).json({
              message: "You can only update your own notifications"
            });
          }
        } else if (req.user.role === "mentor") {
          if (notification.mentor_id !== req.user.mentor_id) {
            return res.status(403).json({
              message: "You can only update your own notifications"
            });
          }
        } else {
          return res.status(403).json({
            message: "Invalid user role"
          });
        }

        await db.collection("notifications").updateOne(
          { notification_id: notification_id },
          {
            $set: {
              is_read: true
            }
          }
        );

        res.status(200).json({
          message: "Notification marked as read"
        });

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to mark notification as read"
        });
      }
    });
    app.put("/api/notifications/read-all", authenticateToken, async (req, res) => {
      try {
        let filter = {};

        if (req.user.role === "student") {
          filter = { student_id: req.user.student_id };
        } else if (req.user.role === "mentor") {
          filter = { mentor_id: req.user.mentor_id };
        } else {
          return res.status(403).json({
            message: "Invalid user role"
          });
        }

        await db.collection("notifications").updateMany(
          filter,
          {
            $set: {
              is_read: true
            }
          }
        );

        res.status(200).json({
          message: "All notifications marked as read"
        });

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to mark all notifications as read"
        });
      }
    });

    // Get all privacy settings
    app.get("/api/privacy-settings", authenticateToken, async (req, res) => {
      try {
        const privacySettings = await db.collection("privacy_settings")
          .find({})
          .toArray();

        res.status(200).json(privacySettings);

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to fetch privacy settings"
        });
      }
    });
    app.get("/api/teams/:team_id/progress", authenticateToken, async (req, res) => {
      try {
        const team_id = parseInt(req.params.team_id);

        const team = await db.collection("teams").findOne({
          team_id: team_id
        });

        if (!team) return res.status(404).json({ message: "Team not found" });
        const idea = await db.collection("ideas").findOne({ _id: new ObjectId(team.idea_id) });
        const access = await getIdeaAccess(idea, req.user);
        if (!(access.owner || access.member || (req.user.role === "mentor" && access.allowed))) return res.status(403).json({ message: "Team membership required to view progress" });

        const progress = await db.collection("progress")
          .find({ team_id: team_id })
          .sort({ progress_date: -1 })
          .toArray();

        res.status(200).json(progress);

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to fetch team progress"
        });
      }
    });

    app.get("/api/student/guidance-requests", authenticateToken, async (req, res) => {
      try {
        if (req.user.role !== "student") {
          return res.status(403).json({
            message: "Only students can view their guidance requests"
          });
        }

        const student_id = req.user.student_id;

        const requests = await db.collection("collaboration_requests")
          .find({ student_id: student_id })
          .toArray();

        res.status(200).json(requests);

      } catch (error) {
        console.error(error);

        res.status(500).json({
          message: "Failed to fetch guidance requests"
        });
      }
    });

    // =========================================================
    // ML RECOMMENDATION API ROUTES
    // =========================================================

    const ML_API_URL = process.env.ML_API_URL || "http://127.0.0.1:8000";

    // Student -> Student recommendations
    app.get("/api/recommendations/students/:studentId", authenticateToken, async (req, res) => {
      try {
        const studentId = Number(req.params.studentId);
        if (req.user.role !== "student" || Number(req.user.student_id) !== studentId) {
          return res.status(403).json({ message: "You can only request recommendations for your own student profile" });
        }

        const response = await axios.get(
          `${ML_API_URL}/api/recommendations/students/${studentId}`,
          { timeout: 8000 }
        );

        res.status(200).json(response.data);

      } catch (error) {
        console.error("Student recommendation error:", error.message);

        res.status(500).json({
          message: "Failed to fetch student recommendations"
        });
      }
    });


    // Student -> Mentor recommendations
    app.get("/api/recommendations/mentors/:studentId", authenticateToken, async (req, res) => {
      try {
        const studentId = Number(req.params.studentId);
        if (req.user.role !== "student" || Number(req.user.student_id) !== studentId) {
          return res.status(403).json({ message: "You can only request recommendations for your own student profile" });
        }

        const response = await axios.get(
          `${ML_API_URL}/api/recommendations/mentors/${studentId}`,
          { timeout: 8000 }
        );

        res.status(200).json(response.data);

      } catch (error) {
        console.error("Mentor recommendation error:", error.message);

        res.status(500).json({
          message: "Failed to fetch mentor recommendations"
        });
      }
    });


    // Idea -> Student recommendations
    app.get("/api/recommendations/ideas/:ideaId/students", authenticateToken, async (req, res) => {
      try {
        const ideaId = req.params.ideaId;
        if (req.user.role !== "student") {
          return res.status(403).json({ message: "Only student project owners can request project recommendations" });
        }
        if (!ObjectId.isValid(ideaId)) return res.status(400).json({ message: "Invalid idea ID" });
        const idea = await db.collection("ideas").findOne({ _id: new ObjectId(ideaId) });
        if (!idea) return res.status(404).json({ message: "Idea not found" });
        if (Number(idea.student_id) !== Number(req.user.student_id)) {
          return res.status(403).json({ message: "Only the project owner can request student recommendations" });
        }

        const response = await axios.get(
          `${ML_API_URL}/api/recommendations/ideas/${ideaId}/students`,
          { timeout: 8000 }
        );

        res.status(200).json(response.data);

      } catch (error) {
        console.error("Idea recommendation error:", error.message);

        res.status(500).json({
          message: "Failed to fetch student recommendations for idea"
        });
      }
    });
    // Role-scoped messaging: students can chat only with members of the same team;
    // mentors can chat only with the student who requested and received accepted guidance.
    app.get("/api/chat/threads", authenticateToken, async (req, res) => {
      try {
        const user = req.user;
        const threads = [];
        if (user.role === "student") {
          const memberships = await db.collection("team_members").find({ student_id: Number(user.student_id) }).toArray();
          for (const membership of memberships) {
            const team = await db.collection("teams").findOne({ team_id: Number(membership.team_id) });
            if (!team) continue;
            const idea = await db.collection("ideas").findOne({ _id: new ObjectId(String(team.idea_id)) });
            const members = await db.collection("team_members").find({ team_id: Number(team.team_id) }).toArray();
            const people = await Promise.all(members.map(m => db.collection("students").findOne({ student_id: Number(m.student_id) }, { projection: { password: 0 } })));
            threads.push({ thread_id: `team:${team.team_id}`, scope: "team", scope_id: Number(team.team_id), title: team.team_name || idea?.title || "Team chat", participants: people.filter(Boolean).map(p => ({ id: Number(p.student_id), name: `${p.first_name || ""} ${p.last_name || ""}`.trim() })) });
          }
          const accepted = await db.collection("collaboration_requests").find({ student_id: Number(user.student_id), request_status: "Accepted" }).toArray();
          for (const r of accepted) {
            const mentor = await db.collection("mentors").findOne({ mentor_id: Number(r.mentor_id) }, { projection: { password: 0 } });
            const idea = ObjectId.isValid(String(r.idea_id)) ? await db.collection("ideas").findOne({ _id: new ObjectId(String(r.idea_id)) }) : null;
            if (mentor && idea) threads.push({ thread_id: `guidance:${r.request_id}`, scope: "guidance", scope_id: Number(r.request_id), title: `Guidance · ${idea.title || "Project"}`, participants: [{ id: Number(user.student_id), name: "You" }, { id: Number(mentor.mentor_id), name: `${mentor.first_name || ""} ${mentor.last_name || ""}`.trim() || "Mentor" }] });
          }
        } else if (user.role === "mentor") {
          const accepted = await db.collection("collaboration_requests").find({ mentor_id: Number(user.mentor_id), request_status: "Accepted" }).toArray();
          for (const r of accepted) {
            const student = await db.collection("students").findOne({ student_id: Number(r.student_id) }, { projection: { password: 0 } });
            const idea = ObjectId.isValid(String(r.idea_id)) ? await db.collection("ideas").findOne({ _id: new ObjectId(String(r.idea_id)) }) : null;
            if (student && idea) threads.push({ thread_id: `guidance:${r.request_id}`, scope: "guidance", scope_id: Number(r.request_id), title: `Guidance · ${idea.title || "Project"}`, participants: [{ id: Number(student.student_id), name: `${student.first_name || ""} ${student.last_name || ""}`.trim() }, { id: Number(user.mentor_id), name: "You" }] });
          }
        } else return res.status(403).json({ message: "This account cannot use chat" });
        res.json(threads);
      } catch (error) { console.error(error); res.status(500).json({ message: "Failed to load chats" }); }
    });

    async function canUseChat(user, scope, scopeId) {
      if (scope === "team" && user.role === "student") return Boolean(await db.collection("team_members").findOne({ team_id: Number(scopeId), student_id: Number(user.student_id) }));
      if (scope === "guidance") {
        const query = { request_id: Number(scopeId), request_status: "Accepted" };
        query[user.role === "mentor" ? "mentor_id" : "student_id"] = Number(user.role === "mentor" ? user.mentor_id : user.student_id);
        return Boolean(["student", "mentor"].includes(user.role) && await db.collection("collaboration_requests").findOne(query));
      }
      return false;
    }
    app.get("/api/chat/:scope/:scopeId/messages", authenticateToken, async (req, res) => {
      try {
        const scope = req.params.scope; const scopeId = Number(req.params.scopeId);
        if (!Number.isFinite(scopeId) || !(await canUseChat(req.user, scope, scopeId))) return res.status(403).json({ message: "You do not have access to this conversation" });
        const rows = await db.collection("chat_messages").find({ scope, scope_id: scopeId }).sort({ created_at: 1 }).limit(500).toArray();
        res.json(rows);
      } catch (error) { console.error(error); res.status(500).json({ message: "Failed to load messages" }); }
    });
    app.post("/api/chat/:scope/:scopeId/messages", authenticateToken, async (req, res) => {
      try {
        const scope = req.params.scope; const scopeId = Number(req.params.scopeId); const message = String(req.body?.message || "").trim();
        if (!Number.isFinite(scopeId) || !(await canUseChat(req.user, scope, scopeId))) return res.status(403).json({ message: "You do not have access to this conversation" });
        if (!message || message.length > 3000) return res.status(400).json({ message: "Message must contain 1–3000 characters" });
        const senderId = Number(req.user.role === "mentor" ? req.user.mentor_id : req.user.student_id);
        const sender = req.user.role === "mentor"
          ? await db.collection("mentors").findOne({ mentor_id: senderId }, { projection: { first_name: 1, last_name: 1 } })
          : await db.collection("students").findOne({ student_id: senderId }, { projection: { first_name: 1, last_name: 1 } });
        const senderName = `${sender?.first_name || ""} ${sender?.last_name || ""}`.trim() || req.user.email || (req.user.role === "mentor" ? "Mentor" : "Student");
        const row = { message_id: Date.now(), scope, scope_id: scopeId, sender_role: req.user.role, sender_id: senderId, sender_name: senderName, message, created_at: new Date() };
        await db.collection("chat_messages").insertOne(row); res.status(201).json(row);
      } catch (error) { console.error(error); res.status(500).json({ message: "Failed to send message" }); }
    });

    app.listen(PORT, () => {
      console.log(`Server running on http://localhost:${PORT}`);
    });

  } catch (error) {
    console.error("MongoDB connection failed:", error);
  }
}

startServer();